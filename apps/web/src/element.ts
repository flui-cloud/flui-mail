/**
 * Web Component entry: the whole console as <flui-mail-console>.
 *
 * Built as a self-contained bundle with its own Angular inlined, so a host on
 * any Angular version — several majors behind included, or no framework at all
 * — can mount it without recompiling. That is the point of the boundary: the
 * CLI dashboard is Alpine and the hosted dashboard is Angular, and neither has
 * to adopt the other's stack.
 */
import { createApplication } from '@angular/platform-browser';
import { createCustomElement } from '@angular/elements';
import { App } from './app/app';
import { appConfig } from './app/app.config';

export const TAG = 'flui-mail-console';

createApplication(appConfig)
  .then((appRef) => {
    if (!customElements.get(TAG)) {
      customElements.define(TAG, createCustomElement(App, { injector: appRef.injector }));
    }
  })
  .catch((err: unknown) => console.error('[flui-mail-console] bootstrap failed', err));
