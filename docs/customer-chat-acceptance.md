# Customer chat acceptance checklist

Manual checks for both layouts (see [customer-chat-layouts.md](customer-chat-layouts.md)). Component tests cannot confirm appearance, sizing, real keyboards, microphones or screen readers. None of these have been run yet.

Record the browser, version, device and date with the results. Use a test installation and a host page on a registered HTTPS origin.

**[controlled host]** marks checks that need a non-production host where recovery ("View an earlier chat") and the visitor options dialog are switched on. Do not run them against production.

## Desktop (current Chrome, Firefox, Safari)

### Embedded

- [ ] Only the launcher shows before opening; the host page stays clickable around it.
- [ ] The panel is compact, the header and actions wrap without overlapping, and nothing scrolls sideways.
- [ ] Close and Escape return focus to the launcher. Escape with "Chat options" open closes only the menu.
- [ ] A half-typed message is handled on close as before.

### Page

- [ ] The frame is corner-sized until the chat appears, then fills the window. No launcher or close button.
- [ ] With a refused origin or wrong settings, the host page stays visible and usable.
- [ ] The welcome is centred, with the business name in the heading, a message field about 720 px wide and starters below.
- [ ] The conversation column is centred, about 820 px wide; own messages take at most about three quarters of it.
- [ ] Long business names, long words and long links wrap. A long conversation scrolls while the top bar and composer stay in place.
- [ ] Resize from very wide to narrow, and zoom to 200% and 400%: no clipped or overlapping controls.
- [ ] On a host page with a scrollbar, the chat sits beside the scrollbar with neither edge cut off.
- [ ] After loading or reloading, note where focus is and that typing or Tab reaches the message field or the agree button without first clicking the page.
- [ ] A returning visitor sees "Connecting…" and then their conversation, never a flash of the welcome.
- [ ] With the network blocked after the chat opens, a full-page message shows with a working recovery control.

### Both layouts

- [ ] No message is sent before "Agree and start chat"; Enter in the welcome field moves focus to that button only.
- [ ] Enter sends, Shift+Enter adds a line, and the field grows and then scrolls.
- [ ] With an input method (for example Japanese or Chinese), Enter confirms the composition and does not send.
- [ ] Every control is reachable by keyboard in a sensible order with a visible focus ring, including "Chat options", the contact number disclosure and attach, voice and Send.
- [ ] A screen reader announces the icon buttons by name, new replies and status messages.
- [ ] With reduced motion switched on, nothing animates or smooth-scrolls.
- [ ] Record, play back, send and discard a voice message; the microphone indicator goes off afterwards.
- [ ] Start recording on a new chat and confirm the recording survives the first message arriving.
- [ ] Attach, remove and send files; a files-only message sends.
- [ ] Sign in, continue with your account and sign out. Ask for a person, take a staff reply and return to the assistant.
- [ ] There is exactly one Refresh control whenever refreshing is possible.
- [ ] **[controlled host]** "View an earlier chat" opens, works and closes, before and after agreeing.
- [ ] **[controlled host]** The visitor options dialog opens from the header, closes, and returns focus.

## Mobile (iOS Safari, Android Chrome)

- [ ] Both layouts fit the screen in portrait and landscape, including around the notch and home indicator.
- [ ] With the on-screen keyboard open, the message field and Send stay visible; the height recovers when the keyboard closes.
- [ ] Showing and hiding the browser's address bar leaves no gap and hides no controls.
- [ ] Focusing a field does not zoom the page.
- [ ] Note whether the keyboard appears by itself on load in the page layout; it should not hide the welcome.
- [ ] Controls are comfortable to tap (at least 44 px) and close controls are not hard to hit.
- [ ] Voice recording and file picking (camera, photos, files) work.
- [ ] **[controlled host]** "View an earlier chat" and the visitor options dialog fit the screen and can be closed.
