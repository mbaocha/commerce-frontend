# Chat compatibility baseline

From the Commerce checkout with locked dependencies and the shared Playwright browser cache already installed, run the following with a new absolute output directory.

```sh
env -i HOME="$HOME" PATH="$PATH" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" \
  bash scripts/chat-compat/run.sh /private/new-screenshot-directory
```

This builds a disposable production Next application against Commerce's installed packages. Only the generated app imports the templates. Chromium uses a separate loopback host and test transport with a loopback widget. The harness measures decoded resource sizes, checks accessible controls, replay and presentation, and saves private screenshots for comparison with the interactive reference.

This baseline measures the host stack before adding the pinned assistant-ui distribution. It cannot establish library compatibility, site verification, authorization, actual service delivery, provider behavior or acceptance of the customer and staff surfaces. No application routes or persistent data are configured here.
