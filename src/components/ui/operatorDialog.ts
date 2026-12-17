// Browser top-layer dialogs keep focus above an existing booking drawer.
// Escape and dismissal always cancel. Only submitting the form can confirm.
export function operatorDialog(message: string, confirmLabel?: string, fields: { label: string; value?: string }[] = []) {
  const dialog = document.createElement('dialog');
  dialog.className = 'pointer-events-auto w-full max-w-sm rounded-xl border bg-background p-5 text-foreground shadow-lg backdrop:bg-black/40';
  dialog.setAttribute('aria-label', message);
  const form = document.createElement('form');
  form.method = 'dialog';
  const heading = document.createElement('p');
  heading.textContent = message;
  form.append(heading);
  const inputs = fields.map((field) => {
    const label = document.createElement('label');
    label.className = 'mt-3 block text-sm';
    label.textContent = field.label;
    const input = document.createElement('input');
    input.className = 'block w-full rounded border p-2';
    input.value = field.value ?? '';
    label.append(input);
    form.append(label);
    return input;
  });
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'mt-4 rounded bg-primary px-3 py-2 text-primary-foreground';
  submit.value = 'accepted';
  submit.textContent = confirmLabel ?? 'OK';
  if (confirmLabel) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mr-2 rounded border px-3 py-2';
    cancel.textContent = 'Cancel';
    cancel.onclick = () => dialog.close();
    form.append(cancel);
  }
  form.append(submit);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise<string[] | null>((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'accepted' ? inputs.map(input => input.value) : null);
    };
    dialog.showModal();
  });
}
