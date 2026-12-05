const smallScreen = matchMedia('(max-width: 900px)');
const byId = id => document.getElementById(id);
const sidebar = document.querySelector('.controls');
const settings = byId('settings-content');
const settingsPanel = byId('settings-panel');
const settingsToggle = byId('settings-toggle');
const documentPanel = byId('document-panel');
const documentToggle = byId('document-toggle');
const focusButton = byId('focus-mode');
const desktopActions = document.querySelector('.reading-actions');

function closePanel(panel) {
  if (panel.matches(':popover-open')) panel.hidePopover();
}

function placePanel(panel, button) {
  const box = button.getBoundingClientRect();
  const edge = 8;
  const left = Math.max(edge, Math.min(box.left, document.documentElement.clientWidth - panel.offsetWidth - edge));
  panel.style.left = left + 'px';
  panel.style.top = (box.bottom + 5) + 'px';
}

function wirePanel(panel, button) {
  panel.addEventListener('toggle', () => {
    const open = panel.matches(':popover-open');
    button.setAttribute('aria-expanded', String(open));
    if (open) placePanel(panel, button);
  });
}

function updateFocusButton() {
  const phoneSettings = smallScreen.matches && document.body.dataset.focus !== 'true';
  const parent = phoneSettings ? byId('phone-focus-slot') : desktopActions;
  if (focusButton.parentElement !== parent) parent.append(focusButton);
}

function arrangeControls() {
  closePanel(settingsPanel);
  const target = smallScreen.matches ? settingsPanel : sidebar;
  if (settings.parentElement !== target) target.append(settings);
  updateFocusButton();
}

wirePanel(documentPanel, documentToggle);
wirePanel(settingsPanel, settingsToggle);
arrangeControls();
smallScreen.addEventListener('change', arrangeControls);
new MutationObserver(updateFocusButton).observe(document.body, { attributes: true, attributeFilter: ['data-focus'] });

window.addEventListener('resize', () => {
  for (const [panel, button] of [[documentPanel, documentToggle], [settingsPanel, settingsToggle]]) {
    if (panel.matches(':popover-open')) placePanel(panel, button);
  }
});
documentPanel.addEventListener('click', event => {
  if (event.target.closest('button')) closePanel(documentPanel);
});
settings.addEventListener('click', event => {
  if (event.target.closest('[data-mode], #guide-toggle, #focus-mode, #read-aloud, #word-reader')) {
    closePanel(settingsPanel);
  }
// Close the popover before the activated control opens a modal dialog.
}, { capture: true });

const helpDialog = byId('help-dialog');
byId('open-help').addEventListener('click', () => {
  closePanel(documentPanel);
  helpDialog.showModal();
});
byId('close-help').addEventListener('click', () => helpDialog.close());
helpDialog.addEventListener('close', () => documentToggle.focus({ preventScroll: true }));
if (window.folioNative || matchMedia('(display-mode: standalone)').matches || navigator.standalone) {
  byId('install-guide').hidden = true;
}
