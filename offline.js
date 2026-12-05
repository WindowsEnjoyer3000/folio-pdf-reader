export function startOfflineStatus(container) {
  function show(message, retry) {
    const hadFocus = container.contains(document.activeElement);
    container.replaceChildren(message);
    if (hadFocus) container.focus();
    if (!retry) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet-button';
    button.textContent = 'Retry';
    button.onclick = event => {
      event.stopPropagation();
      retry();
    };
    container.append(' ', button);
  }

  if (window.folioNative) return show('Ready offline');
  if (!window.isSecureContext) return show('Wi-Fi reader · keep the PC connected.');
  if (!('serviceWorker' in navigator)) return show('Offline setup is unavailable in this browser.');

  const workers = navigator.serviceWorker;
  const initialController = workers.controller;
  let registration;
  function refresh() {
    const installing = registration?.installing;
    if (installing) {
      show(registration.active ? 'Downloading reader update…' : 'Preparing offline reading…');
      return;
    }
    if (initialController && workers.controller && initialController !== workers.controller) {
      show('Reader updated. Reopen Folio when you finish reading.');
    } else if (workers.controller || registration?.active?.state === 'activated') {
      show('Ready offline');
    } else {
      show('Preparing offline reading…');
    }
  }
  async function register() {
    show('Preparing offline reading…');
    try {
      if (registration) {
        await registration.update();
      } else {
        registration = await workers.register('./sw.js');
        registration.addEventListener('updatefound', trackInstallation);
      }
      trackInstallation();
      if (!registration.active && !registration.installing && !registration.waiting) {
        show('Offline setup did not finish.', register);
      }
    } catch {
      show('Offline setup did not finish. Check your connection.', register);
    }
  }
  const watched = new WeakSet();
  function trackInstallation() {
    const worker = registration?.installing || registration?.waiting;
    if (worker && !watched.has(worker)) {
      watched.add(worker);
      worker.addEventListener('statechange', () => {
        if (worker.state === 'redundant') {
          if (!registration.active) registration = undefined;
          show(workers.controller ? 'Reader update interrupted.' : 'Offline setup interrupted.', register);
        } else refresh();
      });
    }
    refresh();
  }
  workers.addEventListener('controllerchange', refresh);
  register();
}
