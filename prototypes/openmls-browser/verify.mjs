// Usage: node prototypes/openmls-browser/verify.mjs <wasm-bindgen-nodejs-output.js>
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

assert.equal(process.argv.length, 3, 'provide the wasm-bindgen Node.js output path');
const require = createRequire(import.meta.url);
const { Client } = require(resolve(process.argv[2]));
const encode = new TextEncoder();
const decode = new TextDecoder();

let alice = new Client('alice');
let bob = new Client('bob');
alice.create_group('synthetic-checkpoint-group');
const membership = alice.add_member(bob.key_package());
bob.join(membership.welcome, membership.tree);

const outbound = alice.send_checkpointed(encode.encode('hello bob'));
const received = bob.receive_checkpointed(outbound.packet);
assert.equal(decode.decode(received.plaintext), 'hello bob');

alice = Client.restore(outbound.checkpoint);
bob = Client.restore(received.checkpoint);
assert.throws(() => bob.receive(outbound.packet));

const reply = bob.send_checkpointed(encode.encode('hello alice'));
const replyReceived = alice.receive_checkpointed(reply.packet);
assert.equal(decode.decode(replyReceived.plaintext), 'hello alice');
alice = Client.restore(replyReceived.checkpoint);
bob = Client.restore(reply.checkpoint);
const next = alice.send_checkpointed(encode.encode('after restore'));
assert.equal(decode.decode(bob.receive_checkpointed(next.packet).plaintext), 'after restore');

const checkpoint = Buffer.from(next.checkpoint);
const badMagic = Buffer.from(checkpoint);
badMagic[0] ^= 0xff;
assert.throws(() => Client.restore(badMagic), /invalid checkpoint magic/);
assert.throws(() => Client.restore(checkpoint.subarray(0, -1)), /truncated checkpoint/);
assert.throws(() => Client.restore(Buffer.concat([checkpoint, Buffer.from([0])])), /trailing checkpoint data/);

const groupLength = checkpoint.readUInt16BE(6);
const nameLength = checkpoint.readUInt16BE(8);
const publicKeyLength = checkpoint.readUInt16BE(10);
const count = checkpoint.readUInt32BE(12);
assert.ok(count > 0, 'checkpoint must contain at least one storage entry');
const firstEntry = 16 + groupLength + nameLength + publicKeyLength;
const firstEntryLength = 8 + checkpoint.readUInt32BE(firstEntry) + checkpoint.readUInt32BE(firstEntry + 4);
const duplicate = Buffer.concat([checkpoint, checkpoint.subarray(firstEntry, firstEntry + firstEntryLength)]);
duplicate.writeUInt32BE(count + 1, 12);
assert.throws(() => Client.restore(duplicate), /duplicate checkpoint key/);

console.log('PASS: OpenMLS checkpoint, restore, replay and malformed checkpoint checks');
