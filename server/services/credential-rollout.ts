/** Operator attestation, not proof that legacy servers have stopped. */
export function assertCredentialRollout(env: Partial<NodeJS.ProcessEnv>): void {
  const hosted = env.NODE_ENV === 'production' || env.RENDER === 'true';
  if (hosted && env.LFF_CREDENTIAL_CUTOVER !== 'account-owned-v1') {
    throw new Error('Credential cutover required: rehearse migration in staging, drain legacy auth writers, then set LFF_CREDENTIAL_CUTOVER=account-owned-v1. See docs/AUTH_CREDENTIAL_MIGRATION.md.');
  }
}
