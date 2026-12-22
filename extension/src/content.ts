// Injected into the open chat tab on a click (chrome.scripting, from the panel), only on
// a site whose adapter the person turned on. It answers one message at a time from the
// panel and does nothing by itself: it never sends a message, opens or reloads a chat,
// or reads anything but the chat box and the last reply.

import { fillInput, findInput, lastReply, siteFor } from './adapters.ts';

type Request = { type: 'detect' } | { type: 'fill'; text: string } | { type: 'read' };

declare global {
  interface Window {
    __agentHandoffRelay?: boolean;
  }
}

if (!window.__agentHandoffRelay) {
  window.__agentHandoffRelay = true;
  chrome.runtime.onMessage.addListener((message: Request, _sender, reply) => {
    const site = siteFor(location.href);
    if (!site) {
      reply({ error: 'This is not a chat site the extension knows.' });
      return;
    }
    switch (message.type) {
      case 'detect':
        reply({ site: site.id, input: Boolean(findInput(document, site)) });
        return;
      case 'fill': {
        const input = findInput(document, site);
        if (!input) {
          reply({
            error: `Could not find the chat box on this ${site.name} page. Copy the brief and paste it yourself.`,
          });
          return;
        }
        reply(
          fillInput(input, message.text)
            ? { ok: true }
            : { error: 'The chat box did not take the brief. Copy it and paste it yourself.' },
        );
        return;
      }
      case 'read': {
        const read = lastReply(document, site);
        if ('text' in read) reply({ text: read.text });
        else
          reply({
            error:
              read.error === 'streaming'
                ? 'The reply is still being written; wait until it is done.'
                : `Could not find a reply on this ${site.name} page. Copy it and paste it into the answer box yourself.`,
          });
        return;
      }
    }
  });
}
