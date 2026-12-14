import { AppError } from '../../../packages/protocol/src/admission.ts';

export type AccessDecision = {
  projectId?: string;
  id: string;
  state: 'pending' | 'denied';
  expires: number;
};
export const temporaryAccessMs = 15 * 60 * 1000;

// Pending requests have no authority. Only the project list on the grant does.
export class AccessRequests {
  private constructor(
    private store: DurableObjectStorage,
    readonly key: string,
    readonly rows: AccessDecision[],
  ) {}
  static async load(store: DurableObjectStorage, generation: string) {
    const key = 'project-requests:' + generation;
    const saved = (await store.get<AccessDecision[]>(key)) ?? [];
    const rows = saved.filter(({ expires }) => expires > Date.now());
    if (rows.length !== saved.length) await store.put(key, rows);
    return new AccessRequests(store, key, rows);
  }
  async request(projectId?: string) {
    let row = this.rows.find((item) => item.projectId === projectId);
    if (row?.state === 'denied')
      throw new AppError(
        'FORBIDDEN',
        'The user declined this project request',
        403,
      );
    if (!row) {
      if (this.rows.length >= 128)
        throw new AppError(
          'BACKPRESSURE',
          'Too many project requests for this collaborator',
          429,
        );
      row = {
        projectId,
        id: crypto.randomUUID(),
        state: 'pending',
        expires: Date.now() + temporaryAccessMs,
      };
      this.rows.push(row);
      await this.store.put(this.key, this.rows);
    }
    return { code: 'ACCESS_CONFIRMATION_REQUIRED', accessRequestId: row.id };
  }
  pending(id: string) {
    const row = this.rows.find(
      (row) =>
        row.id === id && row.state === 'pending' && row.expires > Date.now(),
    );
    if (!row)
      throw new AppError('REQUEST_EXPIRED', 'Access request expired', 404);
    return row;
  }
  async deny(id: string) {
    const row = this.pending(id);
    row.state = 'denied';
    row.expires = Date.now() + temporaryAccessMs;
    await this.store.put(this.key, this.rows);
  }
}
