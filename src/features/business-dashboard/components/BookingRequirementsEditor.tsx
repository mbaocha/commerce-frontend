'use client';

import { useId, useEffect, useState } from 'react';

import {
  publishBookingRequirements,
  readBookingRequirementsEditor,
  validateBookingRequirements,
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

const button = 'rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50';
const primary = 'rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50';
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
    <fieldset className="space-y-2">
      <label htmlFor={id} className="text-sm font-medium">{title}</label>
      <select id={id} className={input} value={key} onChange={event => {
        const name = event.target.value;
        onChange(name ? { [name]: [] } : null);
      }}>
        <option value="">No condition</option>
        {fields.map(field => <option key={field.name} value={field.name}>{field.display_label || labelFor(field.name)}</option>)}
      </select>
      {options.map(({ value: choice }) => (
        <label key={choice} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={value?.[key]?.includes(choice) ?? false} onChange={event => {
            const selected = value?.[key] ?? [];
            onChange({ [key]: event.target.checked ? [...selected, choice] : selected.filter(item => item !== choice) });
          }} />
          {choice}
        </label>
      ))}
    </fieldset>
  );
}

export default function BookingRequirementsEditor({ serviceId, initiallyOpen = false }: {
  serviceId?: number;
  initiallyOpen?: boolean;
}) {
  const id = useId();
  const service = serviceId == null ? undefined : String(serviceId);
  const [snapshot, setSnapshot] = useState<Loaded | null>(null);
  const [document, setDocument] = useState<Document>(empty);
  const [editing, setEditing] = useState<Editor | null>(null);
  const [active, setActive] = useState(initiallyOpen);
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  async function load(afterSave = false) {
    setBusy(true);
    setError('');
    try {
      const result = await readBookingRequirementsEditor();
      if (!result.ok) {
        setError(afterSave ? 'Requirements were saved. Reload to confirm the current settings.' : result.message);
        return false;
      }
      setSnapshot(result.data);
      const published = result.data.entity_configuration as Partial<Document> | null;
      setDocument({
        schema_version: 1,
        entities: published?.entities ?? {},
        service_overrides: published?.service_overrides ?? {},
      });
      setEditing(null);
      setChanged(false);
      setStatus('');
      return true;
    } catch {
      setError(afterSave ? 'Requirements were saved. Reload to confirm the current settings.' : 'Booking requirements could not be loaded. Try again.');
      return false;
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (active) void load();
  }, [active, service]);

  const local = service ? document.service_overrides[service] ?? {} : {};
  const fields: Definition[] = [
    ...(snapshot?.definitions ?? []).filter(field => field.origin !== 'business' || field.name in document.entities),
    ...Object.entries(document.entities).flatMap(([name, field]) => (
      snapshot?.definitions.some(item => item.name === name) || field.enabled === false ? [] : [{
        name, type: field.type ?? 'text', origin: 'business' as const,
      }]
    )),
  ];
  const enabled = fields.filter(field => {
    if (document.entities[field.name]?.enabled === false) return field.origin === 'platform';
    if (!service || field.origin !== 'business') return true;
    return local[field.name]?.applicable !== undefined
      || (document.entities[field.name]?.applicable ?? field.applicable ?? true);
  });
  const conditionFields = fields.map(field => ({
    ...field, ...document.entities[field.name], ...local[field.name],
  })).filter(field => field.name !== editing?.key && field.type === 'enum' && field.enabled !== false);
  const modify = (next: Document) => {
    setDocument(next);
    setChanged(true);
    setError('');
    setStatus('');
  };
  const patchLocal = (key: string, change: Change | null) => {
    const overrides = { ...local };
    if (change) overrides[key] = change;
    else delete overrides[key];
    return { ...document.service_overrides, [service!]: overrides };
  };
  const startEdit = (field: Definition) => {
    const global = document.entities[field.name] ?? {};
    const effective = { ...field, ...global, ...local[field.name] };
    const editable = !service || exclusiveToService(document, field.name, service);
    setEditing({
      key: field.name,
      label: effective.display_label || labelFor(field.name),
      change: editable ? {
        ...effective, values: global.values ?? field.values,
      } : {
        ...local[field.name], required: effective.required ?? false, applicable: effective.applicable ?? true,
        required_when: effective.required_when, applicable_when: effective.applicable_when,
      },
      canEditDefinition: editable,
    });
  };

  const add = () => setEditing({
    key: '', label: '', change: { type: 'text', required: false, applicable: true }, canEditDefinition: true,
  });

  const apply = () => {
    if (!editing || !snapshot) return;
    const title = editing.label.trim();
    if (!title) {
      setError('Enter a name for the requirement.');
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
      setError('Enter unique answer choices within the displayed limits.');
      return;
    }
    if (editing.canEditDefinition && description && bytes(description) > snapshot.limits.description_bytes) {
      setError('Shorten the optional description.');
      return;
    }
    if ([required_when, applicable_when].some(rule => rule && !Object.values(rule)[0]?.length)) {
      setError('Select at least one answer for each condition.');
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
      if (!field || field.origin === 'business') {
        update.type = type ?? 'text';
        update.role ??= 'booking_subject';
      }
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
    if (service) {
      modify({ ...document, service_overrides: patchLocal(field.name,
        document.entities[field.name]?.applicable === false ? null : { ...local[field.name], applicable: false }) });
    } else {
      const entities = { ...document.entities };
      delete entities[field.name];
      modify({ ...document, entities });
    }
  };

  async function publish(validateOnly: boolean) {
    if (!snapshot) return;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const result = await (validateOnly ? validateBookingRequirements : publishBookingRequirements)(
        document, snapshot.revision,
      );
      if (!result.ok) {
        setError(result.code === 'stale' || result.code === 'changed'
          ? 'Another change was saved. Reload the current requirements before applying your changes again.'
          : result.message);
        return;
      }
      if ('revision' in result.data && typeof result.data.revision === 'string') {
        setSnapshot({ ...snapshot, revision: result.data.revision });
        setChanged(false);
        if (await load(true)) setStatus('Booking requirements saved.');
      } else {
        setStatus('Requirements are valid.');
      }
    } catch {
      setError('Booking requirements could not be saved. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <details open={initiallyOpen || undefined} className="rounded-lg border border-border p-4" onToggle={event => {
      if (event.currentTarget.open) setActive(true);
    }}>
      <summary className="cursor-pointer text-base font-semibold">Booking requirements</summary>
      {active && (
        <div className="mt-4 space-y-4">
          {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
          {status && <p role="status" className="text-sm">{status}</p>}
          {busy && <p role="status" className="text-sm text-muted-foreground">{snapshot ? 'Working…' : 'Loading requirements…'}</p>}
          {!snapshot && !busy && <button type="button" className={button} onClick={() => void load()}>Try again</button>}
          {snapshot && (
            <>
              {enabled.length === 0 && <p className="text-sm text-muted-foreground">No requirements yet.</p>}
              {enabled.map(field => {
                const effective = { ...field, ...document.entities[field.name], ...local[field.name] };
                const protectedField = field.origin === 'platform';
                return (
                  <div key={field.name} className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
                    <div className="min-w-0">
                      <p className="break-words text-sm font-medium">{effective.display_label || labelFor(field.name)}</p>
                      <p className="text-xs text-muted-foreground">
                        {protectedField ? 'Platform · Protected' : field.origin === 'vertical' ? 'Industry default' : 'Business requirement'}
                        {service && !protectedField ? local[field.name] ? ' · Service settings' : ' · Inherited' : ''}
                        {effective.applicable === false ? ' · Inactive' : effective.required ? ' · Required' : effective.required_when ? ' · Conditionally required' : ' · Optional'}
                      </p>
                    </div>
                    {!protectedField && (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className={button} disabled={busy} onClick={() => startEdit(field)}>Edit</button>
                        {(service || field.origin === 'business') && (
                          <button type="button" className={button} disabled={busy} onClick={() => remove(field)}>Remove</button>
                        )}
                        {service && local[field.name] && (
                          <button type="button" className={button} disabled={busy}
                            onClick={() => modify({ ...document, service_overrides: patchLocal(field.name, null) })}>
                            Reset
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {!editing && <button type="button" className={button} disabled={busy} onClick={add}>Add requirement</button>}
              {editing && (
                <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
                  {!editing.key && <p className="text-xs text-muted-foreground">Up to {snapshot.limits.custom_fields} active custom requirements per business.</p>}
                  <label className="block space-y-1 text-sm">
                    <span>Field name</span>
                    <input className={input} value={editing.label} disabled={!editing.canEditDefinition}
                      onChange={event => setEditing({ ...editing, label: event.target.value })} />
                  </label>
                  {editing.canEditDefinition && (
                    <>
                      <label className="block space-y-1 text-sm">
                        <span>Answer type</span>
                        <select className={input} value={editing.change.type ?? 'text'}
                          disabled={fields.some(field => field.name === editing.key && field.origin === 'vertical')}
                          onChange={event => setEditing({ ...editing, change: { ...editing.change, type: event.target.value as 'text' | 'enum' } })}>
                          <option value="text">Short answer</option>
                          <option value="enum">Multiple choice</option>
                        </select>
                      </label>
                      {editing.change.type === 'enum' && (
                        <fieldset className="space-y-2">
                          <legend className="text-sm font-medium">Answer choices</legend>
                          <p className="text-xs text-muted-foreground">Up to {snapshot.limits.enum_values} choices, {snapshot.limits.enum_value_bytes} bytes each.</p>
                          {(editing.change.values ?? []).map((choice, index, values) => (
                            <div key={index} className="flex gap-2">
                              <input aria-label={`Answer choice ${index + 1}`} className={input} value={choice.value}
                                onChange={event => setEditing({ ...editing, change: {
                                  ...editing.change, values: values.map((item, n) => n === index ? { ...item, value: event.target.value } : item),
                                } })} />
                              <button type="button" className={button} aria-label={`Remove answer choice ${index + 1}`}
                                onClick={() => setEditing({ ...editing, change: {
                                  ...editing.change, values: values.filter((_, n) => n !== index),
                                } })}>Remove</button>
                            </div>
                          ))}
                          <button type="button" className={button}
                            disabled={(editing.change.values?.length ?? 0) >= snapshot.limits.enum_values}
                            onClick={() => setEditing({ ...editing, change: {
                              ...editing.change, values: [...(editing.change.values ?? []), { value: '' }],
                            } })}>Add choice</button>
                        </fieldset>
                      )}
                      <label className="block space-y-1 text-sm">
                        <span>Optional description</span>
                        <input className={input} value={editing.change.description ?? ''}
                          onChange={event => setEditing({ ...editing, change: { ...editing.change, description: event.target.value } })} />
                      </label>
                    </>
                  )}
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={editing.change.required ?? false}
                      onChange={event => setEditing({ ...editing, change: { ...editing.change, required: event.target.checked } })} />
                    Required
                  </label>
                  <details className="space-y-2">
                    <summary className="cursor-pointer text-sm font-medium">Advanced conditions</summary>
                    {([['applicable_when', 'Ask only when'], ['required_when', 'Require when']] as const).map(([key, title]) => (
                      <ConditionEditor key={key} title={title} value={editing.change[key]}
                        fields={conditionFields}
                        onChange={rule => setEditing({ ...editing, change: { ...editing.change, [key]: rule } })} />
                    ))}
                  </details>
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={primary} onClick={apply}>Apply requirement</button>
                    <button type="button" className={button} onClick={() => setEditing(null)}>Cancel</button>
                  </div>
                </div>
              )}
              {changed && !editing && (
                <div className="flex flex-wrap gap-2" aria-labelledby={id}>
                  <span id={id} className="sr-only">Publish requirements</span>
                  <button type="button" className={primary} disabled={busy} onClick={() => void publish(false)}>Save requirements</button>
                  <button type="button" className={button} disabled={busy} onClick={() => void publish(true)}>Check requirements</button>
                </div>
              )}
              <button type="button" className={button} disabled={busy} onClick={() => void load()}>Reload requirements</button>
            </>
          )}
        </div>
      )}
    </details>
  );
}
