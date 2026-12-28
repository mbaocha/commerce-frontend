'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { Check, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import {
  publishBookingRequirements,
  readBookingRequirementsEditor,
} from '@/app/actions/booking-requirements';
import ServiceImageEditor from '@/features/onboarding/ServiceImageEditor';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

type Loaded = Extract<Awaited<ReturnType<typeof readBookingRequirementsEditor>>, { ok: true }>['data'];
type Definition = Loaded['definitions'][number];
type Rule = Record<string, string[]>;
type Change = {
  type?: Definition['type'];
  currency?: string;
  unit?: string;
  formats?: string[];
  retention_class?: string;
  category?: string;
  acknowledge?: boolean;
  channel_restricted?: boolean;
  question_batch?: number;
  activate_on_selection?: boolean;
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
  schema_version: 1 | 2 | 3 | 4 | 5;
  entities: Record<string, Change>;
  service_overrides: Record<string, Record<string, Change>>;
};
type Editor = { key: string; label: string; change: Change };
type Assignment = {
  scope: 'all' | 'selected';
  selected: string[];
  overrides: Record<string, Change>;
};
type Service = Loaded['services'][number];

function serviceLabel(service: Service) {
  return service.category ? `${service.name} (${service.category})` : service.name;
}

function effectiveAssignment(base: Change, override?: Change) {
  return (override?.applicable ?? base.applicable) !== false;
}

function OptionImages({ field, services, document, revision }: {
  field: string; services: Service[]; document: Document; revision: string;
}) {
  const [selected, setSelected] = useState('');
  const choices = services.flatMap((service) => {
    const effective = { ...document.entities[field], ...document.service_overrides[String(service.id)]?.[field] };
    return (effective.values ?? []).map(({ value }) => ({
      key: JSON.stringify([service.id, value]), service, value,
    }));
  });
  const current = choices.find(choice => choice.key === selected);
  if (!choices.length) {
    return null;
  }
  return (
    <div className="mt-2">
      <label>
        Option images
        <select className="block max-w-full rounded border p-2" value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">Choose a service and option</option>
          {choices.map(choice => (
            <option key={choice.key} value={choice.key}>{serviceLabel(choice.service)} · {choice.value}</option>
          ))}
        </select>
      </label>
      {current && (
        <ServiceImageEditor key={selected} serviceId={current.service.id} option={{
          fieldName: field, optionValue: current.value, publicationRevision: revision,
        }} />
      )}
    </div>
  );
}

function ServicesSummary({ services }: { services: Service[] }) {
  if (!services.length) {
    return <p className="text-xs text-muted-foreground">No active services</p>;
  }
  return (
    <div className="text-xs text-muted-foreground">
      <span>{services.slice(0, 2).map(serviceLabel).join(', ')}</span>
      {services.length > 2 && (
        <details>
          <summary className="cursor-pointer underline">
            +
            {services.length - 2}
            {' '}
            more
          </summary>
          <ul>{services.slice(2).map(service => <li key={service.id}>{serviceLabel(service)}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

const button = 'rounded-lg border border-border bg-background px-3 py-2 text-[13px] font-semibold hover:bg-muted disabled:opacity-50';
const primary = 'rounded-lg bg-gray-900 px-4 py-2 text-[13px] font-bold text-white hover:bg-gray-800 disabled:opacity-50';
const input = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm';
const answerTypes = [
  ['text', 'Text'],
  ['enum', 'Choice'],
  ['boolean', 'Yes or no'],
  ['integer', 'Whole number'],
  ['decimal', 'Decimal'],
  ['money', 'Money'],
  ['calendar_date', 'Calendar date'],
  ['document', 'Document'],
] as const;

const formatLabels = [['pdf', 'PDF'], ['png', 'PNG'], ['jpeg', 'JPEG']] as const;

function typed(type: Change['type']) {
  return !!type && !['text', 'enum', 'catalog', 'document'].includes(type);
}

// Core rejects a channel restriction on these.
const CATALOGUE_FIELDS = ['bookable_item', 'staff'];

// Core rejects a question group on files, confirmed values, WhatsApp-restricted details and catalogue fields.
function canGroup(key: string, change: Change) {
  return !CATALOGUE_FIELDS.includes(key) && change.type !== 'document' && change.type !== 'catalog'
    && !change.acknowledge && !change.channel_restricted;
}

// The publication version a draft needs: 5 for a question group, 4 for a channel restriction, 3 for document fields and
// acknowledgement. Each must also be dropped again when none remain, so that an earlier Core can read
// the tenant (rollback).
function versionFor(document: Document, needsTwo: boolean): Document['schema_version'] {
  const fields = Object.values(document.entities);
  if (fields.some(field => field.question_batch !== undefined)) {
    return 5;
  }
  if (fields.some(field => field.channel_restricted !== undefined)) {
    return 4;
  }
  if (fields.some(field => field.type === 'document' || field.acknowledge)) {
    return 3;
  }
  if (document.schema_version === 3 || document.schema_version === 4 || document.schema_version === 5) {
    return 2;
  }
  return needsTwo ? 2 : document.schema_version;
}

const empty = (): Document => ({ schema_version: 1, entities: {}, service_overrides: {} });

function labelFor(name: string) {
  const label = name.replaceAll('_', ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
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
      <select
        id={id}
        className="max-w-full rounded-md border bg-background p-2"
        value={key}
        onChange={(event) => {
          const name = event.target.value;
          onChange({ [name]: [] });
        }}
      >
        <option value="" disabled>Choose information</option>
        {fields.map(field => <option key={field.name} value={field.name}>{field.display_label || labelFor(field.name)}</option>)}
      </select>
      <span>is</span>
      <details className="relative">
        <summary className={`${button} cursor-pointer list-none [&::-webkit-details-marker]:hidden`} aria-label={`Answers for ${title.toLowerCase()}`}>
          {value?.[key]?.join(', ') || 'Choose answers'}
          {' '}
          ▾
        </summary>
        <fieldset className="absolute left-0 z-10 mt-1 w-max min-w-full max-w-[min(60vw,260px)] rounded-lg border bg-background p-1 shadow-lg">
          <legend className="sr-only">Available answers</legend>
          {options.length === 0 && <p className="p-2 text-muted-foreground">Choose information first.</p>}
          {options.map(({ value: choice }) => (
            <label key={choice} className="flex cursor-pointer items-center gap-2 break-words rounded-md px-2 py-1.5 hover:bg-muted">
              <input
                type="checkbox"
                checked={value?.[key]?.includes(choice) ?? false}
                onChange={(event) => {
                  const selected = value?.[key] ?? [];
                  onChange({ [key]: event.target.checked ? [...selected, choice] : selected.filter(item => item !== choice) });
                }}
              />
              {choice}
            </label>
          ))}
        </fieldset>
      </details>
      {!fields.length && <p className="w-full text-muted-foreground">Add another choice field to use a condition.</p>}
    </div>
  );
}

function RuleControls({ rules, conditionFields, onChange }: {
  rules: Change;
  conditionFields: Definition[];
  onChange: (patch: Change) => void;
}) {
  const id = useId();
  const applicability = rules.applicable_when ? 'conditional' : 'always';
  const requirement = rules.required ? 'required' : rules.required_when ? 'conditional' : 'optional';
  return (
    <>
      <fieldset className="space-y-2 border-t pt-3">
        <legend className="float-left mb-2 w-full pt-2 text-sm font-extrabold">When should we collect this?</legend>
        <label className="clear-both flex items-start gap-2.5 text-sm">
          <input
            type="radio"
            name={`${id}-applicability`}
            className="mt-1 accent-gray-900"
            checked={applicability === 'always'}
            onChange={() => onChange({ applicable_when: null })}
          />
          <span>
            Every booking
            <small className="block text-xs text-muted-foreground">Asked whenever someone books.</small>
          </span>
        </label>
        <label className="flex items-start gap-2.5 text-sm">
          <input
            type="radio"
            name={`${id}-applicability`}
            className="mt-1 accent-gray-900"
            checked={applicability === 'conditional'}
            onChange={() => onChange({ applicable_when: { '': [] } })}
          />
          <span>
            Only when a condition is met
            <small className="block text-xs text-muted-foreground">Based on another answer.</small>
          </span>
        </label>
        {applicability === 'conditional' && (
          <ConditionEditor
            title="Ask only if"
            value={rules.applicable_when}
            fields={conditionFields}
            onChange={rule => onChange({ applicable_when: rule })}
          />
        )}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-extrabold">Is an answer required?</legend>
        {([
          ['optional', 'Optional', 'The customer can skip it.'],
          ['required', 'Required whenever collected', 'The booking can’t be completed without it.'],
          ['conditional', 'Required only when a condition is met', 'Otherwise the customer can skip it.'],
        ] as const).map(([value, label, description]) => (
          <label key={value} className="flex items-start gap-2.5 text-sm">
            <input
              type="radio"
              name={`${id}-requiredness`}
              className="mt-1 accent-gray-900"
              checked={requirement === value}
              onChange={() => onChange({ required: value === 'required', required_when: value === 'conditional' ? { '': [] } : null })}
            />
            <span>
              {label}
              <small className="block text-xs text-muted-foreground">{description}</small>
            </span>
          </label>
        ))}
        {requirement === 'conditional' && (
          <ConditionEditor
            title="Require if"
            value={rules.required_when}
            fields={conditionFields}
            onChange={rule => onChange({ required_when: rule })}
          />
        )}
      </fieldset>
    </>
  );
}

export default function BookingRequirementsEditor() {
  const id = useId();
  const [snapshot, setSnapshot] = useState<Loaded | null>(null);
  const [baseline, setBaseline] = useState<Document>(empty);
  const [document, setDocument] = useState<Document>(empty);
  const [editing, setEditing] = useState<Editor | null>(null);
  const [assignment, setAssignment] = useState<Assignment | null>(null);
  const [serviceSearch, setServiceSearch] = useState('');
  const [exceptionService, setExceptionService] = useState('');
  const [operations, setOperations] = useState<Record<number, 'information' | 'appointment'>>({});
  const activeServices = snapshot?.services ?? [];
  const isInformation = (service: Service) => (operations[service.id] ?? service.completion_operation) === 'information';
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [saved, setSaved] = useState(false);
  const [editorError, setEditorError] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const changed = Object.keys(operations).length > 0 || JSON.stringify(document) !== JSON.stringify(baseline);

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
      // ADR-012 D03: a retired service_assistance key is not carried, so the next save removes it.
      const current: Document = {
        schema_version: configuration?.schema_version === 2 || configuration?.schema_version === 3 || configuration?.schema_version === 4 || configuration?.schema_version === 5 ? configuration.schema_version : 1,
        entities: configuration?.entities ?? {},
        service_overrides: configuration?.service_overrides ?? {},
      };
      setOperations({});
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

  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    if (!saved) {
      return;
    }
    const timer = window.setTimeout(() => setSaved(false), 5000);
    return () => window.clearTimeout(timer);
  }, [saved]);
  useEffect(() => {
    if (!changed && !editing && !saving) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    // Settings and service navigation stay in the same document.
    const guard = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-booking-information-exit]')) {
        return;
      }
      // eslint-disable-next-line no-alert -- The capture handler must synchronously guard unsaved edits before navigation.
      if (!saving && window.confirm('Leave without saving your booking information changes?')) {
        return;
      }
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

  const fields: Definition[] = [
    ...(snapshot?.definitions ?? []).filter(field => field.origin !== 'business' || field.name in document.entities),
    ...Object.entries(document.entities).flatMap(([name, field]) => (
      snapshot?.definitions.some(item => item.name === name) || field.enabled === false
        ? []
        : [{
            name,
            type: field.type ?? 'text',
            origin: 'business' as const,
          }]
    )),
  ];
  const effectiveField = (field: Definition) => ({
    ...field,
    ...document.entities[field.name],
  });
  const fieldLabel = (name: string) => {
    const field = fields.find(item => item.name === name);
    return (field && effectiveField(field).display_label) || labelFor(name);
  };
  const additional = fields.filter(field => field.origin === 'business' && effectiveField(field).enabled !== false);
  const conditionFields = fields.map(effectiveField).filter(field =>
    field.name !== editing?.key && field.type === 'enum' && field.enabled !== false);
  const describe = (rule: Rule) => {
    const [key, choices] = Object.entries(rule)[0] ?? ['', []];
    return key && choices.length ? `${fieldLabel(key)} is ${choices.join(' or ')}` : 'a condition is met';
  };
  const collectedWhen = (field: Change) => {
    if (field.enabled === false || field.applicable === false) {
      return 'Not collected';
    }
    return field.applicable_when ? `If ${describe(field.applicable_when)}` : 'Every booking';
  };
  const collectionRule = (field: Change) => {
    if (field.required) {
      return 'Required';
    }
    return field.required_when ? `Required if ${describe(field.required_when)}` : 'Optional';
  };
  const modify = (next: Document) => {
    setDocument(next);
    if (!stale) {
      setError('');
    }
    setSaved(false);
  };
  const initializeAssignment = (field?: Definition) => {
    const base: Change = field ? effectiveField(field) : {};
    const overrides = Object.fromEntries(activeServices.flatMap(({ id }) => {
      const change = field && document.service_overrides[String(id)]?.[field.name];
      return change ? [[String(id), change]] : [];
    }));
    setAssignment({
      scope: base.applicable === false ? 'selected' : 'all',
      selected: field ? activeServices.map(({ id }) => String(id)).filter(id => effectiveAssignment(base, overrides[id])) : [],
      overrides,
    });
    setServiceSearch('');
    setExceptionService('');
  };
  const startEdit = (field: Definition) => {
    if (field.origin !== 'business') {
      return;
    }
    const effective = effectiveField(field);
    initializeAssignment(field);
    opener.current = window.document.activeElement as HTMLElement;
    setEditorError('');
    setEditing({
      key: field.name,
      label: effective.display_label || labelFor(field.name),
      change: { ...document.entities[field.name], type: effective.type, values: effective.values },
    });
  };

  const add = () => {
    initializeAssignment();
    opener.current = window.document.activeElement as HTMLElement;
    setEditorError('');
    setEditing({
      key: '',
      label: '',
      change: { type: 'text', required: false, applicable: true },
    });
  };

  const apply = () => {
    if (!editing || !snapshot || !assignment || fields.some(field => field.name === editing.key && field.origin !== 'business')) {
      return;
    }
    const title = editing.label.trim();
    if (!title) {
      setEditorError('Enter a name for this information.');
      return;
    }
    const bytes = (value: string) => new TextEncoder().encode(value).length;
    const { type, values, description, required, applicable, required_when, applicable_when } = editing.change;
    const choices = values?.map(choice => ({ ...choice, value: choice.value.trim() })) ?? [];
    if (type === 'enum' && (
      !choices.length || choices.length > snapshot.limits.enum_values
      || choices.some(choice => !choice.value || bytes(choice.value) > snapshot.limits.enum_value_bytes)
      || new Set(choices.map(choice => choice.value.toLowerCase())).size !== choices.length
    )) {
      setEditorError('Enter unique answer choices within the supported limits.');
      return;
    }
    if (description && bytes(description) > snapshot.limits.description_bytes) {
      setEditorError('Shorten the optional description.');
      return;
    }
    if (assignment.scope === 'selected' && !assignment.selected.length
      && (!editing.key || document.entities[editing.key]?.applicable !== false)) {
      setEditorError('Select at least one service.');
      return;
    }
    if (typed(type) && (assignment.scope !== 'selected' || !assignment.selected.length
      || activeServices.some(service => assignment.selected.includes(String(service.id)) && !isInformation(service)))) {
      setEditorError('Select only non-scheduled services for typed answers.');
      return;
    }
    const incompleteCondition = (rule?: Rule | null) => rule && !Object.values(rule)[0]?.length;
    const serviceRules = Object.fromEntries(Object.entries(assignment.overrides).map(([id, change]) => {
      const allServices = assignment.scope === 'all';
      const included = allServices ? change.applicable !== false : assignment.selected.includes(id);
      if (!included && [change.applicable_when, change.required_when].some(incompleteCondition)) {
        // Leave the drawer draft available if the owner reselects the service before saving.
        const previous = document.service_overrides[id]?.[editing.key];
        return [id, allServices ? { ...previous, applicable: false } : previous ?? {}];
      }
      return [id, change];
    }));
    const conditions = [required_when, applicable_when, ...Object.values(serviceRules)
      .flatMap(change => [change.applicable_when, change.required_when])];
    if (conditions.some(incompleteCondition)) {
      setEditorError('Select at least one answer for each condition.');
      return;
    }
    if (type === 'document' && (!editing.change.formats?.length || !editing.change.retention_class)) {
      setEditorError('Choose the accepted file types and how long the file is kept.');
      return;
    }
    const batch = canGroup(editing.key, editing.change) ? editing.change.question_batch : undefined;
    if (batch !== undefined && (!Number.isInteger(batch) || batch < 1)) {
      setEditorError('Enter a whole number of 1 or more for the question group, or leave it empty.');
      return;
    }
    const key = editing.key || `requirement_${title.toLowerCase().replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '').slice(0, 35).replace(/_+$/g, '') || 'detail'}_${crypto.randomUUID().slice(0, 8)}`;
    const entities = { ...document.entities };
    const prior = entities[key] ?? {};
    const update: Change = {
      ...prior,
      display_label: title,
      required,
      applicable,
      required_when,
      applicable_when,
      ...(description?.trim() ? { description: description.trim() } : {}),
    };
    if (!description?.trim()) {
      delete update.description;
    }
    if ((assignment.scope === 'selected') !== (prior.applicable === false)) {
      update.applicable = assignment.scope === 'all';
    }
    update.type = type ?? 'text';
    delete update.currency;
    delete update.unit;
    delete update.formats;
    delete update.retention_class;
    delete update.category;
    delete update.acknowledge;
    if (type !== 'document' && editing.change.acknowledge) {
      update.acknowledge = true;
    }
    delete update.channel_restricted;
    if (editing.change.channel_restricted && !CATALOGUE_FIELDS.includes(editing.key)) {
      update.channel_restricted = true;
    }
    delete update.question_batch;
    if (batch !== undefined) {
      update.question_batch = batch;
    }
    if (type === 'document') {
      // A file is not a detail about who the booking is for.
      delete update.role;
      update.formats = editing.change.formats;
      update.retention_class = editing.change.retention_class;
      if (editing.change.category) {
        update.category = editing.change.category;
      }
    } else if (typed(type)) {
      delete update.role;
      update.applicable = false;
      if (type === 'money') {
        update.currency = editing.change.currency ?? 'GBP';
      }
      if ((type === 'integer' || type === 'decimal') && editing.change.unit?.trim()) {
        update.unit = editing.change.unit.trim();
      }
    } else if (!editing.key || typed(prior.type) || prior.type === 'document') {
      update.role = 'booking_subject';
    }
    if (type === 'enum') {
      update.values = choices;
    } else {
      delete update.values;
    }
    entities[key] = update;

    const assignedOverrides = { ...document.service_overrides };
    const priorScope = prior.applicable === false ? 'selected' : 'all';
    for (const entry of activeServices) {
      const id = String(entry.id);
      const existing = assignedOverrides[id]?.[key];
      const patch = { ...serviceRules[id] };
      if (!patch.applicable_when || (assignment.scope === 'all' && patch.applicable === false) || (assignment.scope === 'selected' && !assignment.selected.includes(id))) {
        delete patch.activate_on_selection;
      }
      if (assignment.scope === 'selected') {
        if (assignment.selected.includes(id)) {
          patch.applicable = true;
        } else if (patch.applicable === true) {
          delete patch.applicable;
        }
      } else if (priorScope !== assignment.scope && patch.applicable === true) {
        delete patch.applicable;
      }
      if (!existing && !Object.keys(patch).length) {
        continue;
      }
      const overrides = { ...assignedOverrides[id] };
      if (Object.keys(patch).length) {
        overrides[key] = patch;
      } else {
        delete overrides[key];
      }
      if (Object.keys(overrides).length) {
        assignedOverrides[id] = overrides;
      } else {
        delete assignedOverrides[id];
      }
    }
    const next: Document = { ...document, entities, service_overrides: assignedOverrides };
    modify({ ...next, schema_version: versionFor(next, typed(type) || Object.values(serviceRules).some(rule => rule.activate_on_selection !== undefined)) });
    setEditing(null);
  };

  const remove = (field: Definition) => {
    if (field.origin !== 'business') {
      return;
    }
    const entities = { ...document.entities };
    delete entities[field.name];
    const service_overrides = { ...document.service_overrides };
    for (const [serviceKey, overrides] of Object.entries(service_overrides)) {
      if (!(field.name in overrides)) {
        continue;
      }
      const remaining = { ...overrides };
      delete remaining[field.name];
      if (Object.keys(remaining).length) {
        service_overrides[serviceKey] = remaining;
      } else {
        delete service_overrides[serviceKey];
      }
    }
    const next: Document = { ...document, entities, service_overrides };
    modify({ ...next, schema_version: versionFor(next, false) });
  };

  async function save() {
    if (!snapshot || saving || stale) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      const changes = Object.entries(operations).map(([id, completion_operation]) => ({
        service_id: Number(id),
        completion_operation,
      }));
      const written = baseline.schema_version === 1 ? undefined : baseline.schema_version;
      const result = changes.length || written
        ? await publishBookingRequirements(document, snapshot.revision, changes, written)
        : await publishBookingRequirements(document, snapshot.revision);
      if (!result.ok) {
        const conflict = result.code === 'stale' || result.code === 'changed';
        setStale(conflict);
        setError(conflict
          ? 'Someone else saved changes. Discard your edits to load the latest settings.'
          : result.code === 'invalid'
            ? result.message.replaceAll('booking requirements', 'booking information')
            : 'Couldn’t save changes. Try again.');
        return;
      }
      setSnapshot({
        ...snapshot,
        revision: result.data.revision,
        services: activeServices.map(service => ({
          ...service,
          completion_operation: operations[service.id] ?? service.completion_operation,
        })),
      });
      setOperations({});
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
    ...fields.filter(field => field.origin !== 'business' && field.name !== 'service').map((field) => {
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
    if (!editing) {
      return;
    }
    setEditorError('');
    setEditing({ ...editing, change: { ...editing.change, ...patch } });
  };
  const drawerField = editing?.change;
  const requirement = drawerField?.required ? 'required' : drawerField?.required_when ? 'conditional' : 'optional';
  const drawerRule = { required: 'An answer is required whenever collected.', conditional: drawerField?.required_when
    ? `An answer is required if ${describe(drawerField.required_when)}.`
    : '', optional: 'The customer can skip it.' }[requirement];
  const columnHeader = (
    <div className="bi-row bi-column-header" aria-hidden="true">
      <span>Information</span>
      <span>Collected when</span>
      <span>Collection rule</span>
      <span />
    </div>
  );

  return (
    <div className="bi-editor space-y-8">
      <header className="space-y-1">
        <h2 className="text-[22px] font-extrabold tracking-tight">Booking information</h2>
        <p className="max-w-[560px] text-sm leading-relaxed text-muted-foreground">
          Manage what your assistant collects when someone books any of your services.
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
              <p className="text-[13px] text-muted-foreground">
                Provided by DialogCart
                {snapshot.business_category_id === 'dental' ? ' for dental practices' : ''}
                .
              </p>
            </div>
            {columnHeader}
            <ul className="-mt-3 divide-y border-b">
              {standard.map(field => (
                <li key={field.name} className="bi-row py-2.5 text-[13px]">
                  <div className="min-w-0">
                    <p className="font-semibold">{field.label}</p>
                    {field.description && <p className="hidden text-xs text-muted-foreground sm:block">{field.description}</p>}
                    <p className="bi-mobile text-xs text-muted-foreground">
                      {field.when}
                      {' '}
                      ·
                      {' '}
                      {field.rule}
                    </p>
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
              {additional.length === 0
                ? (
                    <div className="rounded-[10px] bg-muted/50 p-6 text-center">
                      <p className="text-sm font-bold">Nothing added yet</p>
                      <p className="mx-auto mt-1 max-w-[420px] text-[13px] text-muted-foreground">Ask for details like customer preferences or how they heard about you.</p>
                    </div>
                  )
                : (
                    <>
                      {columnHeader}
                      <ul className="divide-y border-b">
                        {additional.map((field) => {
                          const effective = effectiveField(field);
                          const name = fieldLabel(field.name);
                          const applicableServices = activeServices.filter(entry =>
                            effectiveAssignment(effective, document.service_overrides[String(entry.id)]?.[field.name]));
                          const scoped = applicableServices.map(entry => ({
                            ...effective,
                            ...document.service_overrides[String(entry.id)]?.[field.name],
                          }));
                          const variesWhen = new Set(scoped.map(collectedWhen)).size > 1;
                          const variesRule = new Set(scoped.map(collectionRule)).size > 1;
                          const rule = variesRule ? 'Varies by service' : collectionRule(scoped[0] ?? effective);
                          const displayedWhen = variesWhen ? 'Varies by service' : collectedWhen(scoped[0] ?? effective);
                          return (
                            <li key={field.name} className="bi-row py-2.5 text-[13px]">
                              <div className="min-w-0 break-words">
                                <p className="text-sm font-bold">{name}</p>
                                {effective.type === 'document' && activeServices.some((entry) => {
                                  const rules = { ...effective, ...document.service_overrides[String(entry.id)]?.[field.name] };
                                  return isInformation(entry) && rules.applicable !== false && (rules.required || rules.required_when);
                                }) && (
                                  <p role="alert" className="text-xs text-red-700 dark:text-red-300">Required for a non-scheduled service. Make it optional or not applicable there before saving.</p>
                                )}
                                <p className="text-xs text-muted-foreground">
                                  {effective.type === 'enum'
                                    ? ['Choice', ...[effective.values?.map(item => item.value).join(', ')].filter(Boolean)].join(' · ')
                                    : effective.type === 'catalog' ? 'Catalogue choice' : answerTypes.find(([type]) => type === effective.type)?.[1]}
                                </p>
                                <div>
                                  <p className="text-xs font-medium">{effective.applicable === false ? 'Selected services' : 'All services by default'}</p>
                                  <ServicesSummary services={applicableServices} />
                                  {effective.type === 'enum' && snapshot?.revision && !changed && !stale && !busy && (
                                    <OptionImages key={snapshot.revision} field={field.name} services={applicableServices} document={baseline} revision={snapshot.revision} />
                                  )}
                                </div>
                                <p className="bi-mobile text-xs text-muted-foreground">
                                  {displayedWhen}
                                  {' '}
                                  ·
                                  {' '}
                                  {rule}
                                </p>
                              </div>
                              <span className="bi-desktop break-words text-muted-foreground">{displayedWhen}</span>
                              <span className="bi-desktop"><span className="inline-block break-words rounded-md bg-muted px-2 py-1 text-xs">{rule}</span></span>
                              <div className="bi-desktop flex flex-wrap justify-end gap-1">
                                <button type="button" className={button} disabled={saving || busy} aria-label={`Edit ${name}`} onClick={() => startEdit(field)}>Edit</button>
                                <button
                                  type="button"
                                  className="p-2 text-muted-foreground hover:text-red-700 disabled:opacity-50"
                                  disabled={saving || busy}
                                  aria-label={`Delete ${name}`}
                                  onClick={() => remove(field)}
                                >
                                  Delete
                                </button>
                              </div>
                              <div className="bi-mobile">
                                <DropdownMenu>
                                  <DropdownMenuTrigger disabled={saving || busy} className="size-11 rounded-md font-bold text-muted-foreground" aria-label={`Actions for ${name}`}>⋯</DropdownMenuTrigger>
                                  <DropdownMenuContent align="end">
                                    <DropdownMenuItem onSelect={() => startEdit(field)}>Edit</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => remove(field)}>Delete</DropdownMenuItem>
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
          {activeServices.length > 0 && (
            <fieldset disabled={saving || busy} className="space-y-2">
              <legend className="font-bold">Service scheduling</legend>
              {activeServices.map(service => (
                <label key={service.id} className="flex items-center justify-between gap-3 text-sm">
                  {serviceLabel(service)}
                  <select
                    className={input}
                    value={isInformation(service) ? 'information' : 'appointment'}
                    onChange={(event) => {
                      const next = { ...operations };
                      const value = event.target.value === 'information' ? 'information' : 'appointment';
                      if ((service.completion_operation ?? 'appointment') === value) {
                        delete next[service.id];
                      } else {
                        next[service.id] = value;
                      }
                      setOperations(next);
                      setSaved(false);
                      setError('');
                    }}
                  >
                    <option value="appointment">Scheduled appointment</option>
                    <option value="information">Non-scheduled information</option>
                  </select>
                </label>
              ))}
            </fieldset>
          )}
          {(changed || error || stale) && (
            <div className={`sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-[10px] p-3 sm:px-4 ${error ? 'bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-200' : 'bg-gray-900 text-white'}`}>
              <p role={error ? 'alert' : 'status'} className="text-sm font-semibold">{error || (saving ? 'Saving changes…' : 'Unsaved changes')}</p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`${button} text-foreground`}
                  disabled={saving || busy}
                  onClick={() => {
                    if (stale) {
                      void load();
                    } else {
                      setOperations({});
                      setDocument(baseline);
                      setError('');
                    }
                  }}
                >
                  Discard changes
                </button>
                <button
                  type="button"
                  className={error ? primary : `${button} text-foreground`}
                  disabled={saving || busy || stale}
                  onClick={() => void save()}
                >
                  {saving ? 'Saving…' : 'Save changes'}
                </button>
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

      <Dialog.Root
        open={!!editing}
        onOpenChange={(open) => {
          if (!open) {
            setEditing(null);
          }
        }}
      >
        {editing && drawerField && (
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[60] bg-gray-900/40" />
            <Dialog.Content
              className="fixed inset-y-0 right-0 z-[61] flex w-full max-w-[500px] flex-col bg-background shadow-xl"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (opener.current?.isConnected) {
                  opener.current.focus();
                } else {
                  addButton.current?.focus();
                }
              }}
            >
              <header className="flex items-start justify-between gap-4 border-b px-7 py-5">
                <div>
                  <Dialog.Title className="text-lg font-extrabold">{editing.key ? 'Edit information' : 'Add information'}</Dialog.Title>
                  <Dialog.Description className="text-[13px] text-muted-foreground">
                    {editing.key ? fieldLabel(editing.key) : 'Your assistant will ask for this during booking.'}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild><button type="button" aria-label="Close" className="rounded p-1 text-muted-foreground"><X size={18} /></button></Dialog.Close>
              </header>
              <form
                className="flex min-h-0 flex-1 flex-col"
                onSubmit={(event) => {
                  event.preventDefault();
                  apply();
                }}
              >
                <div className="flex-1 space-y-5 overflow-y-auto px-7 py-5">
                  <label className="block space-y-1.5 text-[13px] font-bold">
                    <span>Name</span>
                    <input
                      className={input}
                      value={editing.label}
                      onChange={(event) => {
                        setEditorError('');
                        setEditing({ ...editing, label: event.target.value });
                      }}
                    />
                  </label>
                  <label className="block space-y-1.5 text-[13px] font-bold">
                    <span>
                      Description
                      <span className="font-normal text-muted-foreground">optional</span>
                    </span>
                    <input className={input} value={drawerField.description ?? ''} onChange={event => changeEditing({ description: event.target.value })} />
                    <span className="block text-xs font-normal text-muted-foreground">Helps your assistant explain why it’s asking.</span>
                  </label>
                  {drawerField.type !== 'catalog' && (
                    <fieldset className="space-y-2">
                      <legend className="text-[13px] font-bold">Answer type</legend>
                      <div className="grid grid-cols-2 rounded-lg bg-muted p-1">
                        {answerTypes.map(([type, label]) => (
                          <button
                            key={type}
                            type="button"
                            aria-pressed={drawerField.type === type}
                            className={`rounded-md py-1.5 text-[13px] font-bold ${drawerField.type === type ? 'bg-background shadow-sm' : 'text-muted-foreground'}`}
                            onClick={() => {
                              changeEditing({ type });
                              if (typed(type) && assignment) {
                                setAssignment({ ...assignment, scope: 'selected' });
                              }
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      {typed(drawerField.type) && <p className="text-sm">Available for non-scheduled services only.</p>}
                      {drawerField.type === 'document' && (
                        <div className="space-y-3">
                          <fieldset className="space-y-1">
                            <legend className="text-[13px] font-bold">Accepted file types</legend>
                            {formatLabels.map(([format, label]) => (
                              <label key={format} className="mr-4 inline-flex items-center gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  checked={drawerField.formats?.includes(format) ?? false}
                                  onChange={(event) => {
                                    const formats = drawerField.formats ?? [];
                                    changeEditing({ formats: event.target.checked ? [...formats, format] : formats.filter(item => item !== format) });
                                  }}
                                />
                                {label}
                              </label>
                            ))}
                            {drawerField.formats?.includes('pdf') && (
                              <p className="text-xs text-muted-foreground">Some PDFs can’t be shown to staff and are refused. The customer is then asked for a photo or image.</p>
                            )}
                          </fieldset>
                          <label className="block text-sm">
                            Keep with the booking for
                            <select className={input} value={drawerField.retention_class ?? ''} onChange={event => changeEditing({ retention_class: event.target.value })}>
                              <option value="" disabled>Choose a period</option>
                              {Object.entries(snapshot?.document_classes ?? {}).map(([name, item]) => <option key={name} value={name}>{item.label}</option>)}
                            </select>
                          </label>
                          {drawerField.retention_class && snapshot?.document_classes[drawerField.retention_class] && (
                            <p className="text-xs text-muted-foreground">
                              Kept for
                              {' '}
                              {snapshot.document_classes[drawerField.retention_class]!.label}
                              , counted from when the booking is made, so it may end before the appointment.
                            </p>
                          )}
                          {(snapshot?.document_categories.length ?? 0) > 0 && (
                            <label className="block text-sm">
                              Category (optional)
                              <select className={input} value={drawerField.category ?? ''} onChange={event => changeEditing({ category: event.target.value })}>
                                <option value="">None</option>
                                {snapshot?.document_categories.map(name => <option key={name}>{name}</option>)}
                              </select>
                            </label>
                          )}
                        </div>
                      )}
                      {drawerField.type === 'money' && (
                        <label className="block text-sm">
                          Currency
                          <select className={input} value={drawerField.currency ?? 'GBP'} onChange={event => changeEditing({ currency: event.target.value })}>
                            {['GBP', 'EUR', 'USD'].map(code => <option key={code}>{code}</option>)}
                          </select>
                        </label>
                      )}
                      {(drawerField.type === 'integer' || drawerField.type === 'decimal') && (
                        <label className="block text-sm">
                          Unit (optional)
                          <input className={input} maxLength={32} value={drawerField.unit ?? ''} onChange={event => changeEditing({ unit: event.target.value })} />
                        </label>
                      )}
                      {drawerField.type === 'enum' && (
                        <>
                          {(drawerField.values ?? []).map((choice, index, values) => (
                            // eslint-disable-next-line react/no-array-index-key -- Controlled option slots have editable, potentially duplicate labels and no persisted IDs.
                            <div key={index} className="flex gap-2">
                              <input
                                aria-label={`Answer option ${index + 1}`}
                                className={input}
                                value={choice.value}
                                onChange={event => changeEditing({ values: values.map((item, n) => n === index ? { ...item, value: event.target.value } : item) })}
                              />
                              <button
                                type="button"
                                className={button}
                                aria-label={`Remove answer option ${index + 1}`}
                                onClick={() => changeEditing({ values: values.filter((_, n) => n !== index) })}
                              >
                                <X size={14} />
                              </button>
                            </div>
                          ))}
                          <button
                            type="button"
                            className="rounded px-1 py-2 text-[13px] font-bold text-blue-600 disabled:opacity-50 dark:text-blue-400"
                            disabled={(drawerField.values?.length ?? 0) >= (snapshot?.limits.enum_values ?? 0)}
                            onClick={() => changeEditing({ values: [...(drawerField.values ?? []), { value: '' }] })}
                          >
                            + Add option
                          </button>
                        </>
                      )}
                    </fieldset>
                  )}
                  {assignment && (
                    <fieldset className="space-y-2 border-t pt-3">
                      <legend className="text-[13px] font-extrabold">Applies to</legend>
                      {(['all', 'selected'] as const).map(scope => (
                        <label key={scope} className="flex items-center gap-2 text-sm">
                          <input
                            type="radio"
                            name={`${id}-scope`}
                            disabled={scope === 'all' && typed(drawerField.type)}
                            checked={assignment.scope === scope}
                            onChange={() => {
                              setAssignment({ ...assignment, scope });
                              setExceptionService('');
                            }}
                          />
                          {scope === 'all' ? 'All services, including future services' : 'Selected services'}
                        </label>
                      ))}
                      {assignment.scope === 'selected' && (
                        <>
                          <label className="block text-sm">
                            Search services
                            <input type="search" className={input} value={serviceSearch} onChange={event => setServiceSearch(event.target.value)} />
                          </label>
                          <div className="max-h-36 space-y-2 overflow-y-auto rounded-md border p-2">
                            {activeServices.filter(entry => serviceLabel(entry).toLowerCase().includes(serviceSearch.trim().toLowerCase()))
                              .map((entry) => {
                                const key = String(entry.id);
                                return (
                                  <label key={key} className="flex items-center gap-2 text-sm">
                                    <input
                                      type="checkbox"
                                      disabled={typed(drawerField.type) && !isInformation(entry) && !assignment.selected.includes(key)}
                                      checked={assignment.selected.includes(key)}
                                      onChange={(event) => {
                                        const selected = event.target.checked
                                          ? [...assignment.selected, key]
                                          : assignment.selected.filter(item => item !== key);
                                        setAssignment({ ...assignment, selected });
                                        if (!event.target.checked && exceptionService === key) {
                                          setExceptionService('');
                                        }
                                        setEditorError('');
                                      }}
                                    />
                                    {serviceLabel(entry)}
                                  </label>
                                );
                              })}
                          </div>
                        </>
                      )}
                    </fieldset>
                  )}
                  {!CATALOGUE_FIELDS.includes(editing.key) && (
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" className="mt-1" checked={drawerField.channel_restricted === true} onChange={event => changeEditing({ channel_restricted: event.target.checked })} />
                      <span>
                        Don’t ask for this in WhatsApp chat
                        <small className="block text-xs text-muted-foreground">For sensitive details. Website chat still asks for it.</small>
                      </span>
                    </label>
                  )}
                  {drawerField.type !== 'document' && (
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" className="mt-1" checked={drawerField.acknowledge === true} onChange={event => changeEditing({ acknowledge: event.target.checked })} />
                      <span>
                        Ask the customer to confirm a value read from a document
                        <small className="block text-xs text-muted-foreground">For sensitive or consequential details.</small>
                      </span>
                    </label>
                  )}
                  {canGroup(editing.key, drawerField) && (
                    <label className="block text-sm">
                      Question group (optional)
                      <input type="number" step="any" inputMode="numeric" className={input} value={drawerField.question_batch ?? ''} onChange={event => changeEditing({ question_batch: event.target.value === '' ? undefined : Number(event.target.value) })} />
                      <small className="block text-xs text-muted-foreground">
                        For non-scheduled services. Details with the same number are asked together, up to five, and lower numbers are asked first.
                        Numbers sent without units or on separate lines may be asked again one at a time.
                      </small>
                    </label>
                  )}
                  <RuleControls
                    rules={drawerField}
                    conditionFields={conditionFields}
                    onChange={changeEditing}
                  />
                  {assignment && (
                    <details className="rounded-lg border p-3">
                      <summary className="cursor-pointer text-sm font-semibold">Service-specific exceptions</summary>
                      <label className="mt-3 block text-sm">
                        Service
                        <select className={input} value={exceptionService} onChange={event => setExceptionService(event.target.value)}>
                          <option value="">Choose a service</option>
                          {activeServices.filter(entry => assignment.scope === 'all' || assignment.selected.includes(String(entry.id)))
                            .map(entry => <option key={entry.id} value={String(entry.id)}>{serviceLabel(entry)}</option>)}
                        </select>
                      </label>
                      {exceptionService && (() => {
                        const override = assignment.overrides[exceptionService] ?? {};
                        const effective = { ...drawerField, ...override };
                        const applyException = (next: Change) => {
                          setAssignment({ ...assignment, overrides: { ...assignment.overrides, [exceptionService]: next } });
                          setEditorError('');
                        };
                        return (
                          <div className="mt-3 space-y-3">
                            {assignment.scope === 'all' && (
                              <label className="flex items-center gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  checked={override.applicable !== false}
                                  onChange={(event) => {
                                    const next = { ...override };
                                    if (event.target.checked) {
                                      delete next.applicable;
                                    } else {
                                      next.applicable = false;
                                      delete next.activate_on_selection;
                                    }
                                    applyException(next);
                                  }}
                                />
                                Collect for this service
                              </label>
                            )}
                            {(assignment.scope === 'selected' || override.applicable !== false) && (
                              <RuleControls
                                rules={effective}
                                conditionFields={conditionFields}
                                onChange={patch => applyException({ ...override, ...patch })}
                              />
                            )}
                            {(assignment.scope === 'selected' || override.applicable !== false) && override.applicable_when && activeServices.some(service => String(service.id) === exceptionService && isInformation(service)) && (
                              <label className="flex items-center gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  checked={override.activate_on_selection === true}
                                  onChange={(event) => {
                                    const next = { ...override };
                                    if (event.target.checked) {
                                      next.activate_on_selection = true;
                                    } else {
                                      delete next.activate_on_selection;
                                    }
                                    applyException(next);
                                  }}
                                />
                                Activate this optional component only when selected
                              </label>
                            )}
                            <button
                              type="button"
                              className={button}
                              onClick={() => {
                                const next = { ...override };
                                delete next.applicable;
                                delete next.applicable_when;
                                delete next.activate_on_selection;
                                delete next.required;
                                delete next.required_when;
                                applyException(next);
                              }}
                            >
                              Reset to shared rules
                            </button>
                          </div>
                        );
                      })()}
                    </details>
                  )}
                  <p className="rounded-lg bg-muted/60 px-3.5 py-3 text-[13px]">
                    <strong>Summary:</strong>
                    {' '}
                    {collectedWhen({ ...drawerField, applicable: true })}
                    .
                    {' '}
                    {drawerRule}
                  </p>
                  {editorError && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{editorError}</p>}
                </div>
                <footer className="flex items-center justify-end gap-2 border-t px-7 py-3.5">
                  {editing.key && (
                    <button
                      type="button"
                      className="mr-auto px-1 py-2 text-[13px] font-semibold text-red-700 dark:text-red-300"
                      onClick={() => {
                        const field = fields.find(item => item.name === editing.key);
                        if (field) {
                          remove(field);
                        }
                        setEditing(null);
                      }}
                    >
                      Delete
                    </button>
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
