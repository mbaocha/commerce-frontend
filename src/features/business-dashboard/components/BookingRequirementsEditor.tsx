'use client';

import { useEffect, useId, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, X } from 'lucide-react';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

import {
  publishBookingRequirements,
  readBookingRequirementsEditor,
} from '@/app/actions/booking-requirements';

type Loaded = Extract<Awaited<ReturnType<typeof readBookingRequirementsEditor>>, { ok: true }>['data'];
type Definition = Loaded['definitions'][number];
type Rule = Record<string, string[]>;
type Change = {
  type?: 'text' | 'enum' | 'catalog';
  role?: 'booking_subject';
  display_label?: string;
  description?: string;
  values?: { value: string; description?: string }[];
  enabled?: boolean;
  applicable?: boolean;
  required?: boolean;
  applicable_when?: Rule | null;
  required_when?: Rule | null;
};
type Document = {
  schema_version: 1;
  entities: Record<string, Change>;
  service_overrides: Record<string, Record<string, Change>>;
};
type Editor = { key: string; label: string; change: Change; canEditDefinition: boolean };

const button = 'rounded-lg border border-border bg-background px-3 py-2 text-[13px] font-semibold hover:bg-muted disabled:opacity-50';
const primary = 'rounded-lg bg-gray-900 px-4 py-2 text-[13px] font-bold text-white hover:bg-gray-800 disabled:opacity-50';
const input = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm';
const empty = (): Document => ({ schema_version: 1, entities: {}, service_overrides: {} });

function labelFor(name: string) {
  const label = name.replaceAll('_', ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function exclusiveToService(document: Document, field: string, service: string) {
  if (document.entities[field]?.applicable !== false) return false;
  const references = Object.entries(document.service_overrides).filter(([, fields]) => field in fields);
  if (references.length !== 1 || references[0]?.[0] !== service) return false;
  const all = [...Object.values(document.entities), ...Object.values(document.service_overrides).flatMap(Object.values)];
  return !all.some(change => [change.applicable_when, change.required_when].some(rule => rule && field in rule));
}

function ConditionEditor({ title, value, fields, onChange }: {
  title: string;
  value?: Rule | null;
  fields: Definition[];
  onChange: (rule: Rule | null) => void;
}) {
  const id = useId();
  const key = Object.keys(value ?? {})[0] ?? '';
  const options = fields.find(field => field.name === key)?.values ?? [];
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/60 p-3 text-[13px]">
      <label htmlFor={id}>{title}</label>
      <select id={id} className="max-w-full rounded-md border bg-background p-2" value={key} onChange={event => {
        const name = event.target.value;
        onChange({ [name]: [] });
      }}>
        <option value="" disabled>Choose information</option>
        {fields.map(field => <option key={field.name} value={field.name}>{field.display_label || labelFor(field.name)}</option>)}
      </select>
      <span>is</span>
      <details className="relative">
        <summary className={`${button} cursor-pointer list-none [&::-webkit-details-marker]:hidden`} aria-label={`Answers for ${title.toLowerCase()}`}>
          {value?.[key]?.join(', ') || 'Choose answers'} ▾
        </summary>
        <fieldset className="absolute left-0 z-10 mt-1 w-max min-w-full max-w-[min(60vw,260px)] rounded-lg border bg-background p-1 shadow-lg">
          <legend className="sr-only">Available answers</legend>
          {options.length === 0 && <p className="p-2 text-muted-foreground">Choose information first.</p>}
          {options.map(({ value: choice }) => (
            <label key={choice} className="flex cursor-pointer items-center gap-2 break-words rounded-md px-2 py-1.5 hover:bg-muted">
              <input type="checkbox" checked={value?.[key]?.includes(choice) ?? false} onChange={event => {
                const selected = value?.[key] ?? [];
                onChange({ [key]: event.target.checked ? [...selected, choice] : selected.filter(item => item !== choice) });
              }} />
              {choice}
            </label>
          ))}
        </fieldset>
      </details>
      {!fields.length && <p className="w-full text-muted-foreground">Add another choice field to use a condition.</p>}
    </div>
  );
}

export default function BookingRequirementsEditor({ serviceId, serviceName, onServices }: {
  serviceId?: number;
  serviceName?: string;
  onServices?: () => void;
}) {
  const id = useId();
  const service = serviceId == null ? undefined : String(serviceId);
  const [snapshot, setSnapshot] = useState<Loaded | null>(null);
  const [baseline, setBaseline] = useState<Document>(empty);
  const [document, setDocument] = useState<Document>(empty);
  const [editing, setEditing] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [saved, setSaved] = useState(false);
  const [editorError, setEditorError] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const changed = JSON.stringify(document) !== JSON.stringify(baseline);

  async function load() {
    setBusy(true);
    setError('');
    try {
      const result = await readBookingRequirementsEditor();
      if (!result.ok) {
        setError(result.code === 'forbidden' ? 'Only the business owner can manage booking information.' : 'Couldn’t load booking information.');
        return;
      }
      const configuration = result.data.entity_configuration as Partial<Document> | null;
      const current: Document = {
        schema_version: 1,
        entities: configuration?.entities ?? {},
        service_overrides: configuration?.service_overrides ?? {},
      };
      setSnapshot(result.data);
      setBaseline(current);
      setDocument(current);
      setStale(false);
      setEditing(null);
    } catch {
      setError('Couldn’t load booking information.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(false), 5000);
    return () => window.clearTimeout(timer);
  }, [saved]);
  useEffect(() => {
    if (!changed && !editing && !saving) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    // Settings and service navigation stay in the same document.
    const guard = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-booking-information-exit]')) return;
      if (!saving && window.confirm('Leave without saving your booking information changes?')) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('click', guard, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('click', guard, true);
    };
  }, [changed, editing, saving]);

  const local = service ? document.service_overrides[service] ?? {} : {};
  const fields: Definition[] = [
    ...(snapshot?.definitions ?? []).filter(field => field.origin !== 'business' || field.name in document.entities),
    ...Object.entries(document.entities).flatMap(([name, field]) => (
      snapshot?.definitions.some(item => item.name === name) || field.enabled === false ? [] : [{
        name, type: field.type ?? 'text', origin: 'business' as const,
      }]
    )),
  ];
  const effectiveField = (field: Definition) => ({
    ...field, ...document.entities[field.name], ...local[field.name],
  });
  const fieldLabel = (name: string) => {
    const field = fields.find(item => item.name === name);
    return (field && effectiveField(field).display_label) || labelFor(name);
  };
  const additional = fields.filter(field => {
    if (field.origin !== 'business') return false;
    const effective = effectiveField(field);
    if (effective.enabled === false) return false;
    return !service || local[field.name]?.applicable !== undefined || effective.applicable !== false;
  });
  const conditionFields = fields.map(effectiveField).filter(field =>
    field.name !== editing?.key && field.type === 'enum' && field.enabled !== false);
  const describe = (rule: Rule) => {
    const [key, choices] = Object.entries(rule)[0] ?? ['', []];
    return key && choices.length ? `${fieldLabel(key)} is ${choices.join(' or ')}` : 'a condition is met';
  };
  const collectedWhen = (field: Change) => {
    if (field.enabled === false || field.applicable === false) return 'Not collected';
    return field.applicable_when ? `If ${describe(field.applicable_when)}` : 'Every booking';
  };
  const collectionRule = (field: Change) => {
    if (field.required) return 'Required';
    return field.required_when ? `Required if ${describe(field.required_when)}` : 'Optional';
  };
  const modify = (next: Document) => {
    setDocument(next);
    if (!stale) setError('');
    setSaved(false);
  };
  const patchLocal = (key: string, change: Change | null) => {
    if (!service) return document.service_overrides;
    const overrides = { ...local };
    const allOverrides = { ...document.service_overrides };
    if (change) overrides[key] = change;
    else delete overrides[key];
    if (Object.keys(overrides).length) allOverrides[service] = overrides;
    else delete allOverrides[service];
    return allOverrides;
  };
  const startEdit = (field: Definition) => {
    if (field.origin !== 'business') return;
    const effective = effectiveField(field);
    const editable = !service || exclusiveToService(document, field.name, service);
    opener.current = window.document.activeElement as HTMLElement;
    setEditorError('');
    setEditing({
      key: field.name,
      label: effective.display_label || labelFor(field.name),
      change: effective,
      canEditDefinition: editable,
    });
  };

  const add = () => {
    opener.current = window.document.activeElement as HTMLElement;
    setEditorError('');
    setEditing({
      key: '', label: '', change: { type: 'text', required: false, applicable: true }, canEditDefinition: true,
    });
  };

  const apply = () => {
    if (!editing || !snapshot || fields.some(field => field.name === editing.key && field.origin !== 'business')) return;
    const title = editing.label.trim();
    if (!title) {
      setEditorError('Enter a name for this information.');
      return;
    }
    const bytes = (value: string) => new TextEncoder().encode(value).length;
    const { type, values, description, required, applicable, required_when, applicable_when } = editing.change;
    const choices = values?.map(choice => ({ ...choice, value: choice.value.trim() })) ?? [];
    if (editing.canEditDefinition && type === 'enum' && (
      !choices.length || choices.length > snapshot.limits.enum_values ||
      choices.some(choice => !choice.value || bytes(choice.value) > snapshot.limits.enum_value_bytes) ||
      new Set(choices.map(choice => choice.value.toLowerCase())).size !== choices.length
    )) {
      setEditorError('Enter unique answer choices within the supported limits.');
      return;
    }
    if (editing.canEditDefinition && description && bytes(description) > snapshot.limits.description_bytes) {
      setEditorError('Shorten the optional description.');
      return;
    }
    if ([required_when, applicable_when].some(rule => rule && !Object.values(rule)[0]?.length)) {
      setEditorError('Select at least one answer for each condition.');
      return;
    }
    const key = editing.key || `requirement_${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '').slice(0, 35).replace(/_+$/g, '') || 'detail'}_${crypto.randomUUID().slice(0, 8)}`;
    const entities = { ...document.entities };
    const prior = entities[key] ?? {};
    const field = fields.find(item => item.name === key);
    const rules = { required, applicable, required_when, applicable_when };
    if (editing.canEditDefinition) {
      const update: Change = {
        ...prior, display_label: title,
        ...(description?.trim() ? { description: description.trim() } : {}),
        ...(!service ? rules : {}),
      };
      if (!description?.trim()) delete update.description;
      update.type = type ?? 'text';
      update.role ??= 'booking_subject';
      if (type === 'enum') update.values = choices;
      else delete update.values;
      if (!editing.key && service) update.applicable = false;
      entities[key] = update;
    }
    const inherited = { required: false, applicable: true, ...field, ...entities[key] };
    const override = Object.fromEntries(Object.entries({ ...local[key], ...rules }).filter(
      ([name, value]) => JSON.stringify(value ?? null) !== JSON.stringify(inherited[name as keyof typeof inherited] ?? null),
    ));
    modify({ ...document, entities, service_overrides: service ? patchLocal(key,
      Object.keys(override).length ? override : null,
    ) : document.service_overrides });
    setEditing(null);
  };

  const remove = (field: Definition) => {
    if (field.origin !== 'business') return;
    if (service && !exclusiveToService(document, field.name, service)) {
      modify({ ...document, service_overrides: patchLocal(field.name,
        document.entities[field.name]?.applicable === false ? null : { ...local[field.name], applicable: false }) });
    } else {
      const entities = { ...document.entities };
      delete entities[field.name];
      const service_overrides = { ...document.service_overrides };
      for (const [serviceKey, overrides] of Object.entries(service_overrides)) {
        if (!(field.name in overrides)) continue;
        const remaining = { ...overrides };
        delete remaining[field.name];
        if (Object.keys(remaining).length) service_overrides[serviceKey] = remaining;
        else delete service_overrides[serviceKey];
      }
      modify({ ...document, entities, service_overrides });
    }
  };

  async function save() {
    if (!snapshot || saving || stale) return;
    setSaving(true);
    setError('');
    try {
      const result = await publishBookingRequirements(document, snapshot.revision);
      if (!result.ok) {
        const conflict = result.code === 'stale' || result.code === 'changed';
        setStale(conflict);
        setError(conflict ? 'Someone else saved changes. Discard your edits to load the latest settings.'
          : result.code === 'invalid' ? result.message.replaceAll('booking requirements', 'booking information')
            : 'Couldn’t save changes. Try again.');
        return;
      }
      setSnapshot({ ...snapshot, revision: result.data.revision });
      setBaseline(document);
      setSaved(true);
    } catch {
      setError('Couldn’t save changes. Try again.');
    } finally {
      setSaving(false);
    }
  }

  const standard = [
    { name: 'service-time', label: 'Service and booking time', description: 'The selected service, date and time', when: 'Every booking', rule: 'Automatic' },
    { name: 'contact-name', label: 'Customer contact name', description: 'The person making the booking. Uses a verified name on file, or asks.', when: 'Every booking', rule: 'Automatic' },
    { name: 'contact-details', label: 'Contact details', description: 'The booking customer’s phone or email, from registration or the messaging channel', when: 'When available', rule: 'Automatic' },
    ...fields.filter(field => field.origin !== 'business' && field.name !== 'service').map(field => {
      const effective = effectiveField(field);
      return {
        name: field.name,
        label: field.name === 'staff' ? 'Staff preference' : fieldLabel(field.name),
        description: field.name === 'staff' ? 'Used when the customer asks for a specific staff member.' : effective.description,
        when: field.name === 'staff' ? 'When requested' : collectedWhen(effective),
        rule: field.name === 'staff' ? 'Optional' : collectionRule(effective),
      };
    }),
  ];
  const changeEditing = (patch: Change) => {
    if (!editing) return;
    setEditorError('');
    setEditing({ ...editing, change: { ...editing.change, ...patch } });
  };
  const drawerField = editing?.change;
  const applicability = drawerField?.applicable === false ? 'inactive' : drawerField?.applicable_when ? 'conditional' : 'always';
  const requirement = drawerField?.required ? 'required' : drawerField?.required_when ? 'conditional' : 'optional';
  const drawerRule = { 'required': 'An answer is required whenever collected.', 'conditional': drawerField?.required_when
    ? `An answer is required if ${describe(drawerField.required_when)}.` : '', 'optional': 'The customer can skip it.' }[requirement];
  const columnHeader = (
    <div className="bi-row bi-columns bi-column-header" aria-hidden="true">
      <span>Information</span><span>Collected when</span><span>Collection rule</span><span />
    </div>
  );

  return (
    <div className={`bi-editor space-y-8 ${service ? 'bi-service' : ''}`}>
      <header className="space-y-1">
        <h2 className="text-[22px] font-extrabold tracking-tight">Booking information</h2>
        <p className="max-w-[560px] text-sm leading-relaxed text-muted-foreground">
          {service ? <>What your assistant collects for <strong className="text-foreground">{serviceName}</strong>. Customise the additional information for this service.</>
            : <>What your assistant collects when someone books. Applies to all services unless customised in{' '}
              <button type="button" data-booking-information-exit className="text-blue-600 hover:underline dark:text-blue-400" onClick={onServices}>Services</button>.</>}
        </p>
      </header>

      {busy && <p role="status" className="text-sm text-muted-foreground">Loading booking information…</p>}
      {!busy && !snapshot && (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>
          <button type="button" className={button} onClick={() => void load()}>Try again</button>
        </div>
      )}

      {snapshot && (
        <>
          <section className="space-y-3" aria-labelledby={`${id}-standard`}>
            <div>
              <h3 id={`${id}-standard`} className="text-[15px] font-extrabold">Standard booking information</h3>
              <p className="text-[13px] text-muted-foreground">Provided by DialogCart{snapshot.business_category_id === 'dental' ? ' for dental practices' : ''}.</p>
            </div>
            {columnHeader}
            <ul className="-mt-3 divide-y border-b">
              {standard.map(field => (
                <li key={field.name} className="bi-row bi-columns py-2.5 text-[13px]">
                  <div className="min-w-0">
                    <p className="font-semibold">{field.label}</p>
                    {field.description && <p className="hidden text-xs text-muted-foreground sm:block">{field.description}</p>}
                    <p className="bi-mobile text-xs text-muted-foreground">{field.when} · {field.rule}</p>
                  </div>
                  <span className="bi-desktop text-muted-foreground">{field.when}</span>
                  <span className="bi-desktop text-muted-foreground">{field.rule}</span>
                  <span className="text-right text-xs text-muted-foreground">Not editable</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="bi-additional" aria-labelledby={`${id}-additional`}>
            <div>
              <h3 id={`${id}-additional`} className="text-[15px] font-extrabold">Additional booking information</h3>
              <p className="text-[13px] text-muted-foreground">Anything else your business needs to know.</p>
            </div>
            <div className="bi-additional-fields">
              {additional.length === 0 ? (
                <div className="rounded-[10px] bg-muted/50 p-6 text-center">
                  <p className="text-sm font-bold">Nothing added yet</p>
                  <p className="mx-auto mt-1 max-w-[420px] text-[13px] text-muted-foreground">Ask for details like customer preferences or how they heard about you.</p>
                </div>
              ) : (
                <>
                  {columnHeader}
                  <ul className="divide-y border-b">
                    {additional.map(field => {
                      const effective = effectiveField(field);
                      const name = fieldLabel(field.name);
                      const rule = collectionRule(effective);
                      const when = !service && effective.applicable === false
                        && Object.values(document.service_overrides).some(overrides => overrides[field.name]?.applicable === true)
                        ? 'Selected services only' : collectedWhen(effective);
                      return (
                        <li key={field.name} className="bi-row bi-columns py-2.5 text-[13px]">
                          <div className="min-w-0 break-words">
                            <p className="text-sm font-bold">{name}</p>
                            <p className="text-xs text-muted-foreground">
                              {effective.type === 'enum' ? ['Choice', ...[effective.values?.map(item => item.value).join(', ')].filter(Boolean)].join(' · ')
                                : effective.type === 'catalog' ? 'Catalogue choice' : 'Text'}
                              {service && (local[field.name] ? ' · Customised' : ' · Inherited')}
                            </p>
                            <p className="bi-mobile text-xs text-muted-foreground">{when} · {rule}</p>
                          </div>
                          <span className="bi-desktop break-words text-muted-foreground">{when}</span>
                          <span className="bi-desktop"><span className="inline-block break-words rounded-md bg-muted px-2 py-1 text-xs">{rule}</span></span>
                          <div className="bi-desktop flex flex-wrap justify-end gap-1">
                            <button type="button" className={button} disabled={saving || busy} aria-label={`Edit ${name}`} onClick={() => startEdit(field)}>Edit</button>
                            {service && local[field.name] && (
                              <button type="button" className={button} disabled={saving || busy} aria-label={`Reset ${name}`}
                                onClick={() => modify({ ...document, service_overrides: patchLocal(field.name, null) })}>Reset</button>
                            )}
                            {(!service || effective.applicable !== false) && (
                              <button type="button" className="px-2 py-2 text-muted-foreground hover:text-red-700 disabled:opacity-50" disabled={saving || busy}
                                aria-label={`${service ? 'Remove' : 'Delete'} ${name}`} onClick={() => remove(field)}>{service ? 'Remove' : 'Delete'}</button>
                            )}
                          </div>
                          <div className="bi-mobile">
                            <DropdownMenu>
                              <DropdownMenuTrigger disabled={saving || busy} className="size-11 rounded-md font-bold text-muted-foreground" aria-label={`Actions for ${name}`}>⋯</DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onSelect={() => startEdit(field)}>Edit</DropdownMenuItem>
                                {service && local[field.name] && (
                                  <DropdownMenuItem onSelect={() => modify({ ...document, service_overrides: patchLocal(field.name, null) })}>Reset to business settings</DropdownMenuItem>
                                )}
                                {(!service || effective.applicable !== false) && (
                                  <DropdownMenuItem onSelect={() => remove(field)}>{service ? 'Remove from service' : 'Delete'}</DropdownMenuItem>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
            <button ref={addButton} type="button" disabled={busy || saving} className={`${primary} bi-add`} onClick={add}>+ Add information</button>
          </section>
          {(changed || error || stale) && (
            <div className={`sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-[10px] p-3 sm:px-4 ${error ? 'bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-200' : 'bg-gray-900 text-white'}`}>
              <p role={error ? 'alert' : 'status'} className="text-sm font-semibold">{error || (saving ? 'Saving changes…' : 'Unsaved changes')}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={`${button} text-foreground`} disabled={saving || busy} onClick={() => {
                  if (stale) void load();
                  else {
                    setDocument(baseline);
                    setError('');
                  }
                }}>Discard changes</button>
                <button type="button" className={error ? primary : `${button} text-foreground`} disabled={saving || busy || stale}
                  onClick={() => void save()}>{saving ? 'Saving…' : 'Save changes'}</button>
              </div>
            </div>
          )}
        </>
      )}

      {saved && (
        <div role="status" className="fixed bottom-6 right-6 z-[60] flex items-center gap-3 rounded-[10px] bg-gray-900 px-4 py-3 text-sm font-semibold text-white shadow-xl">
          <Check aria-hidden size={20} className="rounded-full bg-green-700 p-1" />
          Changes saved.
          <button type="button" aria-label="Dismiss confirmation" className="rounded p-1 text-gray-300" onClick={() => setSaved(false)}><X size={16} /></button>
        </div>
      )}

      <Dialog.Root open={!!editing} onOpenChange={open => { if (!open) setEditing(null); }}>
        {editing && drawerField && (
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[60] bg-gray-900/40" />
            <Dialog.Content className="fixed inset-y-0 right-0 z-[61] flex w-full max-w-[500px] flex-col bg-background shadow-xl"
              onCloseAutoFocus={event => {
                event.preventDefault();
                if (opener.current?.isConnected) opener.current.focus();
                else addButton.current?.focus();
              }}>
              <header className="flex items-start justify-between gap-4 border-b px-7 py-5">
                <div>
                  <Dialog.Title className="text-lg font-extrabold">{editing.key ? 'Edit information' : 'Add information'}</Dialog.Title>
                  <Dialog.Description className="text-[13px] text-muted-foreground">
                    {editing.key ? fieldLabel(editing.key) : 'Your assistant will ask for this during booking.'}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild><button type="button" aria-label="Close" className="rounded p-1 text-muted-foreground"><X size={18} /></button></Dialog.Close>
              </header>
              <form className="flex min-h-0 flex-1 flex-col" onSubmit={event => { event.preventDefault(); apply(); }}>
                <div className="flex-1 space-y-5 overflow-y-auto px-7 py-5">
                  <label className="block space-y-1.5 text-[13px] font-bold">
                    <span>Name</span>
                    <input className={input} value={editing.label} readOnly={!editing.canEditDefinition}
                      onChange={event => { setEditorError(''); setEditing({ ...editing, label: event.target.value }); }} />
                  </label>
                  {editing.canEditDefinition && (
                    <>
                      <label className="block space-y-1.5 text-[13px] font-bold">
                        <span>Description <span className="font-normal text-muted-foreground">optional</span></span>
                        <input className={input} value={drawerField.description ?? ''} onChange={event => changeEditing({ description: event.target.value })} />
                        <span className="block text-xs font-normal text-muted-foreground">Helps your assistant explain why it’s asking.</span>
                      </label>
                      {drawerField.type !== 'catalog' && (
                        <fieldset className="space-y-2">
                          <legend className="text-[13px] font-bold">Answer type</legend>
                          <div className="grid grid-cols-2 rounded-lg bg-muted p-1">
                            {([['text', 'Text'], ['enum', 'Choice']] as const).map(([type, label]) => (
                              <button key={type} type="button" aria-pressed={drawerField.type === type}
                                className={`rounded-md py-1.5 text-[13px] font-bold ${drawerField.type === type ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}
                                onClick={() => changeEditing({ type })}>{label}</button>
                            ))}
                          </div>
                          {drawerField.type === 'enum' && (
                            <>
                              {(drawerField.values ?? []).map((choice, index, values) => (
                                <div key={index} className="flex gap-2">
                                  <input aria-label={`Answer option ${index + 1}`} className={input} value={choice.value}
                                    onChange={event => changeEditing({ values: values.map((item, n) => n === index ? { ...item, value: event.target.value } : item) })} />
                                  <button type="button" className={button} aria-label={`Remove answer option ${index + 1}`}
                                    onClick={() => changeEditing({ values: values.filter((_, n) => n !== index) })}><X size={14} /></button>
                                </div>
                              ))}
                              <button type="button" className="rounded px-1 py-2 text-[13px] font-bold text-blue-600 disabled:opacity-50 dark:text-blue-400"
                                disabled={(drawerField.values?.length ?? 0) >= (snapshot?.limits.enum_values ?? 0)}
                                onClick={() => changeEditing({ values: [...(drawerField.values ?? []), { value: '' }] })}>+ Add option</button>
                            </>
                          )}
                        </fieldset>
                      )}
                    </>
                  )}
                  <fieldset className="space-y-2 border-t pt-3">
                    <legend className="float-left mb-2 w-full pt-2 text-sm font-extrabold">When should we collect this?</legend>
                    <label className="flex clear-both items-start gap-2.5 text-sm">
                      <input type="radio" name={`${id}-applicability`} className="mt-1 accent-gray-900" checked={applicability === 'always'}
                        onChange={() => changeEditing({ applicable: true, applicable_when: null })} />
                      <span>{service ? 'Every booking for this service' : 'Every booking'}<small className="block text-xs text-muted-foreground">Asked whenever someone books.</small></span>
                    </label>
                    <label className="flex items-start gap-2.5 text-sm">
                      <input type="radio" name={`${id}-applicability`} className="mt-1 accent-gray-900" checked={applicability === 'conditional'}
                        onChange={() => changeEditing({ applicable: true, applicable_when: { '': [] } })} />
                      <span>Only when a condition is met<small className="block text-xs text-muted-foreground">Based on another answer.</small></span>
                    </label>
                    {applicability === 'conditional' && (
                      <ConditionEditor title="Ask only if" value={drawerField.applicable_when} fields={conditionFields}
                        onChange={rule => changeEditing({ applicable_when: rule })} />
                    )}
                    {applicability === 'inactive' && <p className="text-xs text-muted-foreground">Currently not collected.</p>}
                  </fieldset>
                  <fieldset className="space-y-2">
                    <legend className="mb-2 text-sm font-extrabold">Is an answer required?</legend>
                    {([
                      ['optional', 'Optional', 'The customer can skip it.'],
                      ['required', 'Required whenever collected', 'The booking can’t be completed without it.'],
                      ['conditional', 'Required only when a condition is met', 'Otherwise the customer can skip it.'],
                    ] as const).map(([value, label, description]) => (
                      <label key={value} className="flex items-start gap-2.5 text-sm">
                        <input type="radio" name={`${id}-requiredness`} className="mt-1 accent-gray-900" checked={requirement === value}
                          onChange={() => changeEditing({ required: value === 'required', required_when: value === 'conditional' ? { '': [] } : null })} />
                        <span>{label}<small className="block text-xs text-muted-foreground">{description}</small></span>
                      </label>
                    ))}
                    {requirement === 'conditional' && (
                      <ConditionEditor title="Require if" value={drawerField.required_when} fields={conditionFields}
                        onChange={rule => changeEditing({ required_when: rule })} />
                    )}
                  </fieldset>
                  <p className="rounded-lg bg-muted/60 px-3.5 py-3 text-[13px]">
                    <strong>Summary:</strong> {collectedWhen(drawerField)}. {drawerRule}
                  </p>
                  {editorError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{editorError}</p>}
                </div>
                <footer className="flex items-center justify-end gap-2 border-t px-7 py-3.5">
                  {editing.key && (!service || drawerField.applicable !== false) && (
                    <button type="button" className="mr-auto px-1 py-2 text-[13px] font-semibold text-red-700 dark:text-red-300" onClick={() => {
                      const field = fields.find(item => item.name === editing.key);
                      if (field) remove(field);
                      setEditing(null);
                    }}>{service ? 'Remove' : 'Delete'}</button>
                  )}
                  <Dialog.Close asChild><button type="button" className={button}>Cancel</button></Dialog.Close>
                  <button type="submit" className={primary}>Save</button>
                </footer>
              </form>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </div>
  );
}
