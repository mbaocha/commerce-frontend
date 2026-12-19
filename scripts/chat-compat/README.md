# Customer chat runtime compatibility

Use a private copy of Commerce's locked dependencies with the reviewed @assistant-ui/react 0.15.41 resolution. Supply the absolute node_modules directory, an existing Playwright browser cache and a fresh output directory.

```sh
env -i HOME="$HOME" PATH="$PATH" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" \
  CHAT_COMPAT_MODULES=/private/app/node_modules \
  bash scripts/chat-compat/run.sh /private/new-screenshot-directory
```

The disposable Next application exercises useExternalStoreRuntime for message projection and submission. The browser checks isolated host styles, keyboard navigation, message identities, replay, labels and fallback across desktop and mobile. The fixture alone supplies ownership and control metadata. The demo's online status is synthetic. No deployed routes, operator authentication or real delivery are tested here.
