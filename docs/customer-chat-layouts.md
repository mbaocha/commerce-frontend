# Customer chat layouts

The customer chat has one engine and two presentations. Sessions, consent, sign-in, sending, files, voice and staff takeover work the same way in both.

## Embedded (default)

A launcher in the bottom-right corner opens a compact panel (up to 400 × 680 px). Nothing changes for an existing installation.

```html
<script async src="https://SERVICE_HOST/dialogcart-chat.js"
  data-installation="INSTALLATION_ID"
  data-revision="REVISION_ID"></script>
```

## Page

Add `data-layout="page"` to make the chat fill the browser window: a slim top bar, a centred welcome with a large message field and starter suggestions, then a centred conversation column.

```html
<script async src="https://SERVICE_HOST/dialogcart-chat.js"
  data-installation="INSTALLATION_ID"
  data-revision="REVISION_ID"
  data-layout="page"></script>
```

`page` is the only accepted value. Anything else gives the embedded layout.

### Prerequisites

The same as for the embedded chat:

- The host page is served over HTTPS, from a different origin than the chat service, and loads the script in the top window (not inside another frame).
- The host page's origin is the one registered for the installation.
- If the host page sets a Content Security Policy, it allows the chat service for scripts and frames.

### Limits

- **It covers the whole host page.** There is no launcher and no close button, and Escape does not close it. Put the script on a page that exists only for chat. Visitors leave it with the browser's Back button; links on the host page are hidden behind the chat.
- **The host page should not scroll.** The chat leaves the host page's scrollbar visible beside it, and scrolling there moves nothing the visitor can see.
- **It needs a host page.** Opening the chat service's `/chat` address directly shows nothing.
- **It appears after a check.** The frame stays corner-sized until the chat service has accepted the site. If the site is refused, or the settings are wrong, the host page stays visible and usable.
- **An existing conversation is shown without a click.** A returning visitor in the same browser sees their conversation as soon as the page loads. Consider this before using the page layout on shared or public devices; the embedded layout keeps the conversation closed until someone opens it.
- **Connection errors fill the page.** If the chat opens but then cannot connect, the visitor sees a full-page message with the usual recovery controls (such as Refresh), not the host page.
- Voice and file controls are not offered until the visitor has chosen "Agree and start chat". A message typed before then stays in the field and is sent only when the visitor chooses Send.
