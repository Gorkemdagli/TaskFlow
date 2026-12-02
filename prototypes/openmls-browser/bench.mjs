import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';

const BENCH_ORIGIN = 'https://openmls-bench.invalid';
const PAGE_TIMEOUT_MS = 30_000;
const ALLOWED_SIZES = new Set([2, 8, 32]);
const USAGE = `Usage: node prototypes/openmls-browser/bench.mjs <wasm-bindgen-web-output.js> --browser=chromium|edge|firefox|webkit [--sizes=2,8,32] [--samples=20] [--messages=20] [--churn] [--memory]

Build the Web target first. For --memory, build with --features bench-alloc.
`;

function positiveInteger(value, label) {
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function parseArguments(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };

  const [modulePath, ...flags] = args;
  if (!modulePath || modulePath.startsWith('--')) throw new Error(USAGE.trim());

  const options = {
    modulePath: resolve(modulePath),
    browser: null,
    sizes: [2, 8, 32],
    samples: 20,
    messages: 20,
    churn: false,
    memory: false,
  };
  const seen = new Set();

  for (const flag of flags) {
    if (flag === '--churn' || flag === '--memory') {
      if (seen.has(flag)) throw new Error(`Duplicate option ${flag}`);
      seen.add(flag);
      options[flag.slice(2)] = true;
      continue;
    }

    const separator = flag.indexOf('=');
    if (separator < 0) throw new Error(`Unknown option ${flag}\n${USAGE.trim()}`);
    const name = flag.slice(0, separator);
    const value = flag.slice(separator + 1);
    if (seen.has(name)) throw new Error(`Duplicate option ${name}`);
    seen.add(name);

    if (name === '--browser') {
      if (!['chromium', 'edge', 'firefox', 'webkit'].includes(value)) {
        throw new Error('--browser must be chromium, edge, firefox, or webkit');
      }
      options.browser = value;
    } else if (name === '--sizes') {
      const sizes = value.split(',').map((item) => positiveInteger(item, '--sizes'));
      if (sizes.some((size) => !ALLOWED_SIZES.has(size)) || new Set(sizes).size !== sizes.length) {
        throw new Error('--sizes must be a unique subset of 2,8,32');
      }
      options.sizes = sizes;
    } else if (name === '--samples') {
      options.samples = positiveInteger(value, '--samples');
    } else if (name === '--messages') {
      options.messages = positiveInteger(value, '--messages');
    } else {
      throw new Error(`Unknown option ${name}\n${USAGE.trim()}`);
    }
  }

  if (!options.browser) throw new Error(`--browser is required\n${USAGE.trim()}`);
  if (extname(options.modulePath) !== '.js') {
    throw new Error('Input must be the .js file emitted by wasm-bindgen --target web');
  }
  return options;
}

async function loadWebModule(modulePath) {
  const moduleStat = await stat(modulePath);
  if (!moduleStat.isFile()) throw new Error(`${modulePath}: expected a regular JavaScript file`);

  const moduleName = basename(modulePath);
  const wasmPath = join(dirname(modulePath), `${basename(modulePath, '.js')}_bg.wasm`);
  const wasmStat = await stat(wasmPath).catch(() => null);
  if (!wasmStat?.isFile()) throw new Error(`${wasmPath}: wasm-bindgen Web output was not found`);

  return {
    moduleName,
    moduleBytes: await readFile(modulePath),
    wasmBytes: await readFile(wasmPath),
  };
}

function summarize(values) {
  if (!values.length) return { observed: 0, p50_ms: null, p95_ms: null };
  const sorted = [...values].sort((left, right) => left - right);
  const nearestRank = (percentile) => sorted[Math.ceil(percentile * sorted.length) - 1];
  return {
    observed: sorted.length,
    p50_ms: Number(nearestRank(0.5).toFixed(3)),
    p95_ms: Number(nearestRank(0.95).toFixed(3)),
  };
}

async function runInFreshPage(browser, module, run) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    const moduleUrl = `/${encodeURIComponent(module.moduleName)}`;
    const wasmName = `${basename(module.moduleName, '.js')}_bg.wasm`;
    const wasmUrl = `/${encodeURIComponent(wasmName)}`;
    const html = `<!doctype html><meta charset="utf-8"><script type="module">
      try {
        const wasmModule = await import(${JSON.stringify(moduleUrl)});
        await wasmModule.default();
        window.__openMlsBench = wasmModule;
        window.__openMlsBenchReady = true;
      } catch (error) {
        window.__openMlsBenchError = error?.stack || String(error);
      }
    </script>`;

    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET' || url.origin !== BENCH_ORIGIN) {
        await route.abort('blockedbyclient');
      } else if (url.pathname === '/') {
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
      } else if (url.pathname === moduleUrl) {
        await route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: module.moduleBytes });
      } else if (url.pathname === wasmUrl) {
        await route.fulfill({ status: 200, contentType: 'application/wasm', body: module.wasmBytes });
      } else {
        await route.abort('blockedbyclient');
      }
    });

    await page.goto(`${BENCH_ORIGIN}/`, { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
    await page.waitForFunction(
      () => window.__openMlsBenchReady || window.__openMlsBenchError,
      null,
      { timeout: PAGE_TIMEOUT_MS },
    );
    const initializationError = await page.evaluate(() => window.__openMlsBenchError ?? null);
    if (initializationError) throw new Error(`WASM initialization failed: ${initializationError}`);
    return await run(page);
  } finally {
    await context.close();
  }
}

async function runMessageBenchmark(page, { size, samples, messages }) {
  return page.evaluate(({ size, samples, messages }) => {
    const { Client } = window.__openMlsBench;
    const encoder = new TextEncoder();
    const encryptionMs = [];
    const decryptionMs = [];
    let roomNumber = 0;

    function createRoom() {
      const clients = Array.from({ length: size }, (_, index) => new Client(`device-${roomNumber}-${index}`));
      clients[0].create_group(`bench-room-${size}-${roomNumber}`);
      for (let index = 1; index < size; index += 1) {
        const packet = clients[0].add_member(clients[index].key_package());
        for (let existing = 1; existing < index; existing += 1) clients[existing].apply_commit(packet.commit);
        clients[index].join(packet.welcome, packet.tree);
      }
      roomNumber += 1;
      return clients;
    }

    function assertPlaintext(actual, expected, label) {
      if (actual.length !== expected.length || actual.some((byte, index) => byte !== expected[index])) {
        throw new Error(`MLS plaintext mismatch: ${label}`);
      }
    }

    function runSample(sampleIndex, messageCount, recordTimings) {
      const clients = createRoom();
      for (let messageIndex = 0; messageIndex < messageCount; messageIndex += 1) {
        const plaintext = encoder.encode(`synthetic size=${size} sample=${sampleIndex} message=${messageIndex}`);
        const startedEncryption = performance.now();
        const packet = clients[0].send(plaintext);
        if (recordTimings) encryptionMs.push(performance.now() - startedEncryption);

        for (let deviceIndex = 1; deviceIndex < clients.length; deviceIndex += 1) {
          const startedDecryption = performance.now();
          const received = clients[deviceIndex].receive(packet);
          if (recordTimings) decryptionMs.push(performance.now() - startedDecryption);
          assertPlaintext(received, plaintext, `sample=${sampleIndex} message=${messageIndex} device=${deviceIndex}`);
        }
      }
    }

    runSample('warmup', 1, false);
    for (let sample = 0; sample < samples; sample += 1) runSample(sample, messages, true);

    return {
      size,
      warmup: { rooms: 1, messages: 1, excluded: true },
      measured: { freshRooms: samples, messagesPerRoom: messages, devices: size },
      timingBoundary: 'Room creation and membership commits are excluded; each observation times one send() or one receiver receive().',
      encryption: summarize(encryptionMs),
      decryption: summarize(decryptionMs),
    };

    function summarize(values) {
      const sorted = [...values].sort((left, right) => left - right);
      const nearestRank = (percentile) => sorted[Math.ceil(percentile * sorted.length) - 1];
      return {
        observed: sorted.length,
        p50_ms: Number(nearestRank(0.5).toFixed(3)),
        p95_ms: Number(nearestRank(0.95).toFixed(3)),
      };
    }
  }, { size, samples, messages });
}

async function runChurnBenchmark(page, { size }) {
  return page.evaluate(({ size }) => {
    const { Client } = window.__openMlsBench;
    const encoder = new TextEncoder();
    const cycles = 10;
    const metrics = {
      removeCommitGenerationMs: [],
      removeCommitApplicationMs: [],
      addCommitGenerationMs: [],
      addCommitApplicationMs: [],
      joinMs: [],
    };
    let roomNumber = 0;

    function createRoom() {
      const clients = Array.from({ length: size }, (_, index) => new Client(`churn-${roomNumber}-${index}`));
      const identities = clients.map((_, index) => `churn-${roomNumber}-${index}`);
      clients[0].create_group(`bench-churn-${size}-${roomNumber}`);
      for (let index = 1; index < size; index += 1) {
        const packet = clients[0].add_member(clients[index].key_package());
        for (let existing = 1; existing < index; existing += 1) clients[existing].apply_commit(packet.commit);
        clients[index].join(packet.welcome, packet.tree);
      }
      roomNumber += 1;
      return { clients, identities };
    }

    function cycle(room, cycleNumber, recordTimings) {
      const { clients, identities } = room;
      const victimIndex = clients.length - 1;
      const leader = clients[0];
      const removeStarted = performance.now();
      const removeCommit = leader.remove_member(identities[victimIndex]);
      if (recordTimings) metrics.removeCommitGenerationMs.push(performance.now() - removeStarted);

      for (let index = 1; index < victimIndex; index += 1) {
        const started = performance.now();
        clients[index].apply_commit(removeCommit);
        if (recordTimings) metrics.removeCommitApplicationMs.push(performance.now() - started);
      }

      const replacementName = `replacement-${size}-${cycleNumber}`;
      const replacement = new Client(replacementName);
      const keyPackage = replacement.key_package();
      const addStarted = performance.now();
      const addPacket = leader.add_member(keyPackage);
      if (recordTimings) metrics.addCommitGenerationMs.push(performance.now() - addStarted);

      for (let index = 1; index < victimIndex; index += 1) {
        const started = performance.now();
        clients[index].apply_commit(addPacket.commit);
        if (recordTimings) metrics.addCommitApplicationMs.push(performance.now() - started);
      }

      const joinStarted = performance.now();
      replacement.join(addPacket.welcome, addPacket.tree);
      if (recordTimings) metrics.joinMs.push(performance.now() - joinStarted);

      clients[victimIndex] = replacement;
      identities[victimIndex] = replacementName;

      const plaintext = encoder.encode(`churn sanity size=${size} cycle=${cycleNumber}`);
      const message = leader.send(plaintext);
      for (let index = 1; index < clients.length; index += 1) {
        const received = clients[index].receive(message);
        if (received.length !== plaintext.length || received.some((byte, offset) => byte !== plaintext[offset])) {
          throw new Error(`Churn message mismatch after cycle ${cycleNumber} at device ${index}`);
        }
      }
    }

    const room = createRoom();
    cycle(room, 'warmup', false);
    for (let cycleNumber = 0; cycleNumber < cycles; cycleNumber += 1) cycle(room, cycleNumber, true);

    return {
      size,
      warmupCycles: 1,
      measuredCycles: cycles,
      devicesAfterEachCycle: size,
      timingBoundary: 'Client construction and key-package creation are excluded; commit generation, peer application, and joining are separate.',
      metrics: Object.fromEntries(Object.entries(metrics).map(([name, values]) => [name, summarize(values)])),
    };

    function summarize(values) {
      const sorted = [...values].sort((left, right) => left - right);
      if (!sorted.length) return { observed: 0, p50_ms: null, p95_ms: null };
      const nearestRank = (percentile) => sorted[Math.ceil(percentile * sorted.length) - 1];
      return {
        observed: sorted.length,
        p50_ms: Number(nearestRank(0.5).toFixed(3)),
        p95_ms: Number(nearestRank(0.95).toFixed(3)),
      };
    }
  }, { size });
}

async function runMemoryBenchmark(page, { size, messages }) {
  return page.evaluate(({ size, messages }) => {
    const {
      Client,
      resetAllocationPeak,
      allocationCurrentBytes,
      allocationPeakBytes,
    } = window.__openMlsBench;
    if (
      typeof resetAllocationPeak !== 'function' ||
      typeof allocationCurrentBytes !== 'function' ||
      typeof allocationPeakBytes !== 'function'
    ) {
      throw new Error('WASM lacks bench-alloc exports. Rebuild with --features bench-alloc before using --memory.');
    }

    const baseline = allocationCurrentBytes();
    resetAllocationPeak();
    const clients = Array.from({ length: size }, (_, index) => new Client(`memory-${size}-${index}`));
    clients[0].create_group(`bench-memory-${size}`);
    for (let index = 1; index < size; index += 1) {
      const packet = clients[0].add_member(clients[index].key_package());
      for (let existing = 1; existing < index; existing += 1) clients[existing].apply_commit(packet.commit);
      clients[index].join(packet.welcome, packet.tree);
    }

    const encoder = new TextEncoder();
    for (let messageIndex = 0; messageIndex < messages; messageIndex += 1) {
      const plaintext = encoder.encode(`memory size=${size} message=${messageIndex}`);
      const packet = clients[0].send(plaintext);
      for (let index = 1; index < clients.length; index += 1) {
        const received = clients[index].receive(packet);
        if (received.length !== plaintext.length || received.some((byte, offset) => byte !== plaintext[offset])) {
          throw new Error(`Memory benchmark plaintext mismatch at message ${messageIndex}, device ${index}`);
        }
      }
    }

    const current = allocationCurrentBytes();
    const peak = allocationPeakBytes();
    if (current < baseline || peak < baseline) {
      throw new Error('WASM allocator counter wrapped; memory measurement is invalid');
    }

    return {
      size,
      warmupCycles: 0,
      measurementBoundary: 'Fresh WASM realm after module initialization; includes Client creation, group setup, and message operations.',
      wasmRustAllocator: {
        retainedBytes: current - baseline,
        peakBytes: peak - baseline,
        measuredMessages: messages,
        excludes: 'JavaScript heap, browser process memory, and untracked WebAssembly linear-memory reservation.',
      },
    };
  }, { size, messages });
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE.trim());
    return;
  }

  const module = await loadWebModule(options.modulePath);
  const browserType = options.browser === 'firefox' ? firefox : options.browser === 'webkit' ? webkit : chromium;
  let browser;
  try {
    browser = await browserType.launch({
      headless: true,
      ...(options.browser === 'edge' ? { channel: 'msedge' } : {}),
    });

    const results = [];
    for (const size of options.sizes) {
      const messaging = await runInFreshPage(browser, module, (page) => runMessageBenchmark(page, {
        size,
        samples: options.samples,
        messages: options.messages,
      }));
      const result = { messaging };

      if (options.churn) {
        result.churn = await runInFreshPage(browser, module, (page) => runChurnBenchmark(page, { size }));
      }
      if (options.memory) {
        result.memory = await runInFreshPage(browser, module, (page) => runMemoryBenchmark(page, {
          size,
          messages: options.messages,
        }));
      }
      results.push(result);
    }

    console.log(JSON.stringify({
      browser: options.browser,
      version: browser.version(),
      config: {
        sizes: options.sizes,
        samples: options.samples,
        messagesPerSample: options.messages,
        churn: options.churn,
        memory: options.memory,
      },
      percentileMethod: 'nearest-rank',
      results,
    }, null, 2));
  } finally {
    await browser?.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
