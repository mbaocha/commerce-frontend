import { parseArgs } from 'node:util';

import { loadEnvConfig } from '@next/env';

const usage = `Usage: npm run --silent whatsapp:endpoint -- <verb> --organization <id> [options]
  create   --actor --phone-number-id --waba-id --app-ref --credential-ref --display-name [--non-production] [--consent-mode notice|explicit]
  verify   --actor --installation --revision
  enable   --actor --installation --revision --contact-verified <number> [--consent-mode notice|explicit]
  disable  --actor --installation --revision
  rotate   --actor --installation --revision --credential-ref
  set-web  --actor --installation --revision (--web-installation <id> | --clear)
  qualify  --actor --installation --revision --gate Q1..Q8 --evidence <reference>
  show     --installation
verify, enable and rotate call Meta with the credential file. disable waits for in-flight work.
Never pass a secret value.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'organization': { type: 'string' },
      'installation': { type: 'string' },
      'actor': { type: 'string' },
      'revision': { type: 'string' },
      'phone-number-id': { type: 'string' },
      'waba-id': { type: 'string' },
      'app-ref': { type: 'string' },
      'credential-ref': { type: 'string' },
      'display-name': { type: 'string' },
      'non-production': { type: 'boolean' },
      'consent-mode': { type: 'string' },
      'contact-verified': { type: 'string' },
      'web-installation': { type: 'string' },
      'clear': { type: 'boolean' },
      'gate': { type: 'string' },
      'evidence': { type: 'string' },
      'help': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [verb, ...extra] = positionals;
  if (!verb || extra.length) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  loadEnvConfig(process.cwd(), process.env.NODE_ENV === 'development');
  const { connection } = await import('../src/libs/DB');
  const endpoints = await import('../src/services/whatsappEndpoints');
  const { createMetaClient } = await import('../src/services/whatsappMeta');
  const meta = createMetaClient();
  // The commands validate every value; absent options arrive as undefined and are refused.
  const organizationId = Number(values.organization);
  const installationId = values.installation!;
  const actor = values.actor!;
  const change = { organizationId, installationId, actor, revision: values.revision! };
  const consentMode = values['consent-mode'] as 'notice' | 'explicit' | undefined;
  const commands: Record<string, () => Promise<unknown>> = {
    'create': () => endpoints.createEndpoint(connection, {
      organizationId,
      actor,
      phoneNumberId: values['phone-number-id']!,
      wabaId: values['waba-id']!,
      appRef: values['app-ref']!,
      credentialRef: values['credential-ref']!,
      displayName: values['display-name']!,
      production: !values['non-production'],
      consentMode,
    }),
    'verify': () => endpoints.verifyEndpoint(connection, change, meta),
    'enable': () => endpoints.enableEndpoint(connection, { ...change, contactVerified: values['contact-verified']!, consentMode }, meta),
    'disable': () => endpoints.disableEndpoint(connection, change),
    'rotate': () => endpoints.rotateEndpoint(connection, { ...change, credentialRef: values['credential-ref']! }, meta),
    'set-web': () => {
      if (!values.clear === !values['web-installation']) {
        throw new endpoints.WhatsappRefusal('Pass exactly one of --web-installation and --clear');
      }
      return endpoints.setWebInstallation(connection, { ...change, webInstallationId: values['web-installation'] ?? null });
    },
    'qualify': () => endpoints.qualifyEndpoint(connection, { ...change, gate: values.gate as 'Q1', evidence: values.evidence! }),
    'show': () => endpoints.showEndpoint(connection, { organizationId, installationId }),
  };
  try {
    const command = Object.hasOwn(commands, verb) ? commands[verb] : undefined;
    if (!command) {
      throw new endpoints.WhatsappRefusal('Unknown verb');
    }
    const result = await command();
    console.log(JSON.stringify({ operation: `whatsapp_endpoint_${verb.replace('-', '_')}`, result }));
    if ((result as { installationDisabled?: boolean }).installationDisabled === false) {
      process.exitCode = 1;
    }
  } catch (error) {
    if (!(error instanceof endpoints.WhatsappRefusal)) {
      throw error;
    }
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await connection.end();
  }
}

// Driver errors and argument values are not echoed: either could contain a pasted secret.
main().catch(() => {
  console.error('WhatsApp endpoint command failed');
  process.exitCode = 1;
});
