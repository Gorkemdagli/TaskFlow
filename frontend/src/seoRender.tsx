import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { LandingPage } from './pages/Landing/LandingPage';
import { i18nReady } from './i18n';

export async function renderLanding() {
  await i18nReady;
  return renderToStaticMarkup(
    <MemoryRouter>
      <LandingPage hasConfirmedSession={false} />
    </MemoryRouter>,
  );
}
