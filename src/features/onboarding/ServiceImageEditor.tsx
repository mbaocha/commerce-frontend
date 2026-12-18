'use client';

import { useEffect, useState } from 'react';

import { loadServiceImage, publishServiceImage } from '@/app/actions/serviceImages';
import type { OptionTarget } from '@/services/serviceImages';

type Image = { id: string; alt: string };

export default function ServiceImageEditor({ serviceId, option }: { serviceId: number; option?: OptionTarget }) {
  const [image, setImage] = useState<Image | null>();
  const [revision, setRevision] = useState<string | null>(null);
  const [file, setFile] = useState<File>();
  const [alt, setAlt] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    loadServiceImage(serviceId, option).then((result) => {
      if (active) {
        if (result.success) {
          setImage(result.image);
          setRevision(result.revision);
        } else {
          setMessage(result.error);
        }
      }
    }).catch(() => active && setMessage('Unable to load the image. Reopen this service.'));
    return () => {
      active = false;
    };
  }, [serviceId, option]);

  async function publish(remove: boolean) {
    if (image === undefined || busy) {
      return;
    }
    const data = new FormData();
    if (!remove) {
      if (!file || !alt.trim() || file.size > 900000) {
        setMessage('Choose an image up to 900 KB and add a description.');
        return;
      }
      data.set('image', file);
      data.set('alt', alt.trim());
    }
    setBusy(true);
    try {
      const result = option
        ? await publishServiceImage(serviceId, revision, remove ? null : data, option)
        : await publishServiceImage(serviceId, revision, remove ? null : data);
      if (result.success) {
        setImage(result.image);
        setRevision(result.revision);
        setFile(undefined);
        setAlt('');
        setMessage(remove ? 'Image removed.' : 'Image published.');
      } else {
        setMessage(result.error);
      }
    } catch {
      setMessage('Unable to verify publication. Reopen this service.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy || image === undefined} className="space-y-2 rounded border p-3">
      <legend>{option ? 'Option image' : 'Service image'}</legend>
      <p>Image changes publish immediately, separately from service edits.</p>
      {image && (
        <p>
          Published description:
          {' '}
          {image.alt}
        </p>
      )}
      <label className="block">
        PNG or JPEG, up to 900 KB
        <input key={image?.id ?? 'empty'} type="file" accept="image/png,image/jpeg" onChange={event => setFile(event.target.files?.[0])} />
      </label>
      <label className="block">
        Image description
        <input className="block w-full rounded border p-2" value={alt} maxLength={300} onChange={event => setAlt(event.target.value)} />
      </label>
      <button className="rounded border p-2" type="button" onClick={() => void publish(false)}>{image ? 'Replace image' : 'Publish image'}</button>
      {image && <button className="ml-2 rounded border p-2" type="button" onClick={() => void publish(true)}>Remove image</button>}
      <p role="status">{message}</p>
    </fieldset>
  );
}
