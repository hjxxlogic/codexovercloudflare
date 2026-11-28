import { AppError } from '../../../packages/protocol/src/admission.ts';

export type AccessScope = {
  action: 'projects' | 'sessions' | 'create' | 'read' | 'write';
  projectId?: string;
  sessionId?: string;
};
export type AccessDecision = AccessScope & {
  id: string;
  state: 'pending' | 'denied' | 'allowed';
  expires: number | null;
};
export const temporaryAccessMs = 15 * 60 * 1000;
const sameScope = (a: AccessScope, b: AccessScope) =>
  a.action === b.action &&
  a.projectId === b.projectId &&
  a.sessionId === b.sessionId;

// CollaborationDO serializes requests and partitions storage by host and manager.
export class AccessRequests {
  private constructor(
    private store: DurableObjectStorage,
    private key: string,
    readonly rows: AccessDecision[],
  ) {}
  static async load(store: DurableObjectStorage, generation: string) {
    const key = 'access:' + generation;
    const saved = (await store.get<AccessDecision[]>(key)) ?? [];
    const rows = saved.filter(
      ({ expires }) => expires === null || expires > Date.now(),
    );
    if (rows.length !== saved.length) await store.put(key, rows);
    return new AccessRequests(store, key, rows);
  }
  allows(scope: AccessScope) {
    return this.rows.some(
      (row) =>
        row.state === 'allowed' &&
        sameScope(row, scope) &&
        (row.expires === null || row.expires > Date.now()),
    );
  }
  async request(scope: AccessScope) {
    let row = this.rows.find((item) => sameScope(item, scope));
    if (row?.state === 'denied')
      throw new AppError(
        'FORBIDDEN',
        'The user declined this access request',
        403,
      );
    if (!row) {
      if (this.rows.length >= 128)
        throw new AppError(
          'BACKPRESSURE',
          'Too many access requests for this collaborator',
          429,
        );
      row = {
        ...scope,
        id: crypto.randomUUID(),
        state: 'pending',
        expires: Date.now() + temporaryAccessMs,
      };
      this.rows.push(row);
      await this.store.put(this.key, this.rows);
    }
    return { code: 'ACCESS_CONFIRMATION_REQUIRED', accessRequestId: row.id };
  }
  async decide(
    id: string,
    decision: 'temporary' | 'permanent' | 'deny' | 'revoke',
  ) {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index < 0)
      throw new AppError('REQUEST_EXPIRED', 'Access request expired', 404);
    const row = this.rows[index];
    if (decision === 'revoke' && row.state === 'allowed')
      this.rows.splice(index, 1);
    else if (row.state === 'pending' && decision !== 'revoke') {
      row.state = decision === 'deny' ? 'denied' : 'allowed';
      row.expires =
        decision === 'permanent' ? null : Date.now() + temporaryAccessMs;
    } else
      throw new AppError('CONFLICT', 'Access request already resolved', 409);
    await this.store.put(this.key, this.rows);
  }
}
