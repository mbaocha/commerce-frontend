import { parseArgs } from 'node:util';

import { loadEnvConfig } from '@next/env';

// ADR-012 5D: operator command, run through `stack.sh offboard-attachments` with writers drained.
async function main() {
  const { values } = parseArgs({
    options: {
      'organization': { type: 'string' },
      'clerk-organization': { type: 'string' },
    },
  });
  const organization = values.organization ?? '';
  const clerkOrganization = values['clerk-organization'] ?? '';
  if (!/^[1-9]\d{0,8}$/.test(organization) || !/^org_[A-Za-z0-9]{1,64}$/.test(clerkOrganization)) {
    console.error('Usage: offboard-attachments --organization ID --clerk-organization org_ID; nothing was deleted');
    process.exitCode = 1;
    return;
  }
  // stack.sh requires the acknowledgement to be the only output.
  loadEnvConfig(process.cwd(), process.env.NODE_ENV === 'development', { info: () => {}, error: console.error });
  const { connection } = await import('../src/libs/DB');
  const { offboardAttachments, OffboardingRefused } = await import('../src/services/attachmentDeletion');
  try {
    const outstanding = await offboardAttachments(Number(organization), clerkOrganization);
    console.log(`chat-offboarding-committed ${outstanding}`);
  } catch (error) {
    if (!(error instanceof OffboardingRefused)) {
      throw error;
    }
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await connection.end();
  }
}

main().catch(() => {
  // A commit can succeed and its answer be lost, so this never claims that nothing changed.
  console.error('Offboarding was not acknowledged; the intent may already be committed. Run the command again.');
  process.exitCode = 1;
});
