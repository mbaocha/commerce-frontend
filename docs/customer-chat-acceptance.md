# Customer chat acceptance checklist

Manual checks for both layouts (see [customer-chat-layouts.md](customer-chat-layouts.md)). Component tests cannot confirm appearance, sizing, real keyboards, microphones or screen readers. None of these have been run yet.

Record the browser, version, device and date with the results. Use a test installation and a host page on a registered HTTPS origin.

**[controlled host]** marks checks that need a non-production host where recovery ("View an earlier chat") and the visitor options dialog are switched on. Do not run them against production.

## Before you start

- Two test organisations (A and B), each with an owner; plus a non-owner member of A. Sign in at `/business-dashboard/v2`. The older `/business-dashboard` page does not reopen the Customer Messages tab from a link.
- A test installation for A, once without `data-layout` and once with `data-layout="page"`, and a customer account for sign-in checks.
- For voice, file and staff checks, a test environment where those features are available. If a control is absent because its feature is off, record "not available", not a pass.

## Business settings: Customer Messages

Open Settings, then Customer Messages (`/business-dashboard/v2?section=settings&tab=customer-messages`), on desktop and on a phone.

- [ ] The tab is in the settings list, and Profile no longer shows voice or file controls. Reloading the page reopens the same tab.
- [ ] Voice messages and Customer files each have a switch, a short description and On or Off; the text wraps cleanly on a phone.
- [ ] Changing a switch shows "Saving…" and then "Saved". Both switches are disabled meanwhile, and the change is still there after a reload.
- [ ] With files switched off, a new customer chat offers no file control; switched back on, it returns (where file sharing is available). Repeat for voice.
- [ ] **Permission:** the non-owner member sees "We couldn’t load these settings. You may need owner access." and no switches.
- [ ] **Load failure:** open the tab with the network blocked: the same message shows, and "Try again" works once the network is back.
- [ ] **Save failure:** with the tab open in two windows, change a switch in one and then a switch in the other. The second says "Not saved. Try again." and shows what is actually stored; trying again works.
- [ ] **Separate organisations:** give A and B different settings. Switching organisation shows only that organisation's settings, and changing B leaves A unchanged.
- [ ] The switches work by keyboard, show a focus ring, and are announced with their name and state.

Website chat, on the same tab. Use a website on the approved list that you can add a file and a script to.

- [ ] With no website yet, "Website address" and "Continue" show. An address typed without `https://` is accepted; an `http://` address shows "Enter your website's address, like https://www.example.com".
- [ ] An address that is not on the approved list shows "This website isn't set up for chat yet. Check the address, or contact DialogCart to add it."
- [ ] An approved address shows Off and two steps. Both "Copy" buttons copy exactly what is shown and say "Copied"; long text wraps on a phone.
- [ ] **Copy refused:** with clipboard access blocked, "Couldn't copy. Select the text and copy it." shows.
- [ ] "Turn on chat" before the file and script are published shows "We couldn't find the code on your website. Check both steps, then try again." and stays Off.
- [ ] With both published, "Turn on chat" shows "Checking your website…", then On, and the chat appears on the website. It is still On after a reload.
- [ ] "Turn off chat" asks for confirmation. "Keep chat on" and Escape change nothing and return focus to the button. Confirming shows Off, and an open customer chat loses access.
- [ ] With a second website, "Add another website" and "Set up" work, and websites that are on are listed first.
- [ ] A website removed from the approved list says "This website isn't approved for chat. Contact DialogCart to add it." and can still be turned off.
- [ ] **Permission:** the non-owner member sees "We couldn't load website chat. You may need administrator access." and no websites.
- [ ] **Load failure:** with the network blocked the same message shows, and "Try again" works once the network is back.
- [ ] **Separate organisations:** A's websites never show for B.
- [ ] Customer chat, under Administration, no longer has an installation box.
- [ ] Everything works by keyboard and by touch on a phone; results and errors are announced by a screen reader.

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
- [ ] **Lost connection:** after agreeing, block the network and press "Refresh messages": "History unavailable. Refresh to check for replies." shows in the chat. With the network back, "Refresh messages" works.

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
- [ ] **Wrong files:** a Word file and a PDF over 5 MB are each refused with a clear reason, and typed text and accepted files stay. The file picker may hide Word files; choose "All files" if it offers that, otherwise record that it could not be selected. After three files, no more can be added.
- [ ] **Failed upload:** with the network blocked, a file offers "Retry upload" and "Remove", and Send waits until that is resolved.
- [ ] **Contact number:** an incomplete number shows the country-code message and does not send; a correct or empty one does.
- [ ] **Message too long:** after agreeing, paste about 2,000 Chinese characters: "Shorten your message to send it." shows and Send is off. (Long English text is instead cut off at 4,096 characters and can still be sent.)
- [ ] **Microphone refused:** a clear message shows and typing still works.
- [ ] **Failed start:** block the network, then agree: "We couldn’t start the chat. Please try again." shows. In the page layout, a message typed before agreeing stays; the embedded layout has no message field until you agree.
- [ ] In the page layout, status and error lines sit in the same centred column as the composer.
- [ ] **Separate businesses:** a chat on an installation for B shows B's name and none of the conversation held with A in the same browser.
- [ ] Sign in, continue with your account and sign out. Ask for a person, take a staff reply and return to the assistant.
- [ ] There is exactly one Refresh control whenever refreshing is possible.
- [ ] **[controlled host]** "View an earlier chat" is offered before agreeing, and opens, works and closes. It is not offered during a chat, and returns only if access to that chat is refused.
- [ ] **[controlled host]** The visitor options dialog opens from the header, closes, and returns focus. Its text, fields and buttons have readable colours in both layouts, with no header colours leaking in.

## Mobile (iOS Safari, Android Chrome)

- [ ] Both layouts fit the screen in portrait and landscape, including around the notch and home indicator.
- [ ] With the on-screen keyboard open, the message field and Send stay visible; the height recovers when the keyboard closes.
- [ ] Showing and hiding the browser's address bar leaves no gap and hides no controls.
- [ ] Focusing a field does not zoom the page.
- [ ] Note whether the keyboard appears by itself on load in the page layout; it should not hide the welcome.
- [ ] Controls are comfortable to tap (at least 44 px) and close controls are not hard to hit.
- [ ] Voice recording and file picking (camera, photos, files) work.
- [ ] **[controlled host]** "View an earlier chat" and the visitor options dialog fit the screen and can be closed.

## Returning after 30 days, and WhatsApp linking

Use a signed-in test customer. The WhatsApp rows need a test number and `CHAT_CHANNEL_LINKING=1`; without them, record "not available". None of these have been run yet.

- [ ] Return to a signed-in chat after more than one hour and less than 30 days: "Continue with your account" brings the same conversation back. After 30 days it does not.
- [ ] Sign out of the account elsewhere, then return: the earlier conversation is not shown.
- [ ] With the sign-in provider or Core unreachable, returning says "Sign-in is unavailable right now. Please try again." and works once it is back. A new, unstarted chat may still be used without signing in.
- [ ] "Continue on WhatsApp" opens WhatsApp with the message ready; after sending it, the WhatsApp chat continues for the same customer.
- [ ] A "Continue on the web" link from WhatsApp opens the chat after sign-in. An expired or already used link is refused with one plain answer.
- [ ] With Core unreachable while opening that link, it asks to try again, and the same link still works afterwards.

## Outstanding browser obligations

These come from the approved proposal (CCUI-1 is obligation 1, and so on); CCUI-10 was added with the website chat settings. Component tests cover the behaviour; the parts below need a browser and remain owed until you record a result.

| ID | What the browser must confirm | Where above |
|---|---|---|
| CCUI-1 | Real frame sizes, and a refused site leaving the host page usable | Embedded; Page |
| CCUI-2 | Page layout opening, focus on load, returning visitor | Page |
| CCUI-3 | Nothing sent before agreement; failed start | Both layouts |
| CCUI-4 | Voice, files, sign-in and staff handover working the same in both layouts | Both layouts; Mobile |
| CCUI-6 | Real keyboards and input methods; invalid input | Both layouts; Mobile |
| CCUI-7 | Menu, single Refresh, and the visitor dialog with its colours | Both layouts |
| CCUI-8 | Settings tab: link, saving, failures, permission, separate organisations | Business settings |
| CCUI-9 | Keyboard order, screen reader, focus return, reduced motion, 44 px targets, zoom | Both layouts; Page; Mobile |
| CCUI-10 | Website chat settings: adding, turning on and off, copying, failures, permission, separate organisations | Business settings |

CCUI-5 (existing automated suites) has no browser part.
