'use client';

import { defaultConfig } from '@/config/defaults';

export default function ConfigTest() {
  return (
    <div className="p-8">
      <h1 className="mb-4 text-2xl font-bold">Config Test Page</h1>

      <div className="space-y-4">
        <div>
          <h2 className="mb-2 text-lg font-semibold">Default Holidays:</h2>
          <pre className="rounded bg-gray-100 p-4">
            {JSON.stringify(defaultConfig.holidays, null, 2)}
          </pre>
        </div>

        <div>
          <h2 className="mb-2 text-lg font-semibold">Holidays Count:</h2>
          <p className="text-lg">
            {defaultConfig.holidays.length}
            {' '}
            holidays
          </p>
        </div>

        <div>
          <h2 className="mb-2 text-lg font-semibold">First Holiday:</h2>
          <p>
            {defaultConfig.holidays[0]?.date}
            {' '}
            -
            {' '}
            {defaultConfig.holidays[0]?.notes}
          </p>
        </div>
      </div>
    </div>
  );
}
