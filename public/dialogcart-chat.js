(() => {
  const script = document.currentScript;
  if (!script || window !== window.top || location.protocol !== 'https:') {
    return;
  }
  const { installation, revision, layout } = script.dataset;
  const page = layout === 'page';
  const valid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!valid.test(installation) || !valid.test(revision)) {
    return;
  }
  const service = new URL(script.src).origin;
  if (service === location.origin || !service.startsWith('https://')) {
    return;
  }
  function mount() {
    const frame = document.createElement('iframe');
    frame.title = 'Customer chat';
    frame.referrerPolicy = 'no-referrer';
    frame.allow = 'microphone';
    frame.src = `${service}/chat?${new URLSearchParams({ installation, origin: location.origin, ...(page ? { layout } : {}) })}`;
    frame.style.cssText = 'position:fixed;right:0;bottom:0;border:0;z-index:2147483646;background:transparent;width:168px;height:72px';
    window.addEventListener('message', (event) => {
      if (event.source !== frame.contentWindow || event.origin !== service) {
        return;
      }
      if (event.data === 'dc-ready') {
        frame.contentWindow.postMessage('dc-embed', service);
      }
      if (event.data === 'dc-open' || event.data === 'dc-close') {
        frame.style.width = event.data === 'dc-open' ? (page ? '100%' : 'min(400px,100vw)') : '168px';
        frame.style.height = event.data === 'dc-open' ? (page ? '100dvh' : 'min(680px,100dvh)') : '72px';
      }
    });
    document.body.append(frame);
  }
  if (document.body) {
    mount();
  } else {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  }
})();
