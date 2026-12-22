'use client';

import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { CategoryEdit } from '@/services/chatOperators';

import { loadCategories, saveCategory } from './actions';

type Data = NonNullable<Awaited<ReturnType<typeof loadCategories>>>;
type Draft = Extract<CategoryEdit, { action: 'save' }>['item'];

export default function Categories() {
  const [data, setData] = useState<Data>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const eligible = (item: Draft) => item.members.filter(id => data?.responders.some(person => person.membership === id));
  async function update(command?: CategoryEdit) {
    if (busy) {
      return;
    }
    setBusy(true);
    setStatus('Checking current access…');
    try {
      const saved = command ? await saveCategory(command) : null;
      const result = await loadCategories();
      setData(result ?? undefined);
      setDraft(undefined);
      if (!result) {
        setStatus('Categories unavailable. Check administrator access and refresh.');
      } else if (!command) {
        setStatus('Categories refreshed.');
      } else if (saved && saved === result.revision) {
        setStatus(command.action === 'retire' ? 'Category retired.' : 'Category saved.');
      } else {
        setStatus('Change unconfirmed. Check the refreshed list before trying again.');
      }
    } catch {
      setDraft(undefined);
      setData(undefined);
      setStatus('Status unknown. Refresh to check your categories.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby="categories-title" className="space-y-3 rounded-xl border p-5 [overflow-wrap:anywhere]">
      <h2 id="categories-title" className="font-semibold">Assistance categories</h2>
      <p className="text-sm">Describe the questions each team handles. Only members with reply permission can be selected.</p>
      {data && !data.routing && <p className="text-sm">Routing is not active yet.</p>}
      <Button disabled={busy || !!draft} onClick={() => update()}>{data ? 'Refresh categories' : 'Load categories'}</Button>
      <p role="status">{status}</p>
      {data && !draft && (
        <>
          {!data.items.length && <p>No categories configured.</p>}
          {data.items.map(item => (
            <div key={item.id} className="space-y-1 border-t pt-3">
              <h3 className="font-medium">{item.name}</h3>
              <p>{item.description}</p>
              <p className="text-sm">{eligible(item).length ? (`Eligible members: ${eligible(item).length}`) : 'Unstaffed · restricted'}</p>
              {eligible(item).length !== item.members.length && <p>Some selected members are no longer eligible.</p>}
              <Button aria-label={`Edit ${item.name}`} disabled={busy} variant="outline" onClick={() => setDraft(item)}>
                Edit
              </Button>
            </div>
          ))}
          <Button disabled={busy || data.items.length >= 16} onClick={() => setDraft({ id: null, name: '', description: '', members: [] })}>New category</Button>
        </>
      )}
      {data && draft && (
        <form onSubmit={(event) => {
          event.preventDefault();
          void update({ orgId: data.orgId, actor: data.actor, revision: data.revision, action: 'save', item: { ...draft, members: eligible(draft) } });
        }}
        >
          <fieldset disabled={busy} className="space-y-3">
            <label htmlFor="category-name" className="block">
              Category name
              <Input id="category-name" required maxLength={60} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
            </label>
            <label htmlFor="category-description" className="block">
              Description
              <Input id="category-description" required maxLength={240} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} />
            </label>
            <fieldset className="space-y-1">
              <legend>Eligible responders</legend>
              {data.responders.map(person => (
                <label key={person.membership} className="block">
                  <input type="checkbox" checked={draft.members.includes(person.membership)} onChange={e => setDraft({ ...draft, members: e.target.checked ? [...draft.members, person.membership] : draft.members.filter(id => id !== person.membership) })} />
                  {' '}
                  {person.name}
                  {' '}
                  ·
                  {' '}
                  {person.user}
                </label>
              ))}
              {!eligible(draft).length && <p>No eligible responder selected. This category stays restricted.</p>}
              {eligible(draft).length !== draft.members.length && <p>Saving removes members who are no longer eligible.</p>}
            </fieldset>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={!draft.name.trim() || !draft.description.trim() || eligible(draft).length > 100}>Save category</Button>
              <Button type="button" variant="outline" onClick={() => setDraft(undefined)}>Cancel</Button>
              {draft.id && (
                <details>
                  <summary className="cursor-pointer p-2">Retire category</summary>
                  <p>Existing restrictions remain.</p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      if (draft.id) {
                        void update({ orgId: data.orgId, actor: data.actor, revision: data.revision, action: 'retire', id: draft.id });
                      }
                    }}
                  >
                    Confirm retirement
                  </Button>
                </details>
              )}
            </div>
          </fieldset>
        </form>
      )}
    </section>
  );
}
