/**
 * Bots in the staff panel (Klang 0.0.25, U5 for the API, U9 for the screens and the decision;
 * docs/07 point 9, docs/09 bots and the public API): the beta's list, an application with its
 * owner and servers, an account's applications, and suspending and reactivating one.
 * `requireStaff` like every panel route; the beta's list is platform configuration (admins),
 * suspending is moderation (any staff member, like deciding about a person).
 *
 * Suspending is a staff decision (docs/18): a reason of the catalog, the note for the owner, the
 * internal note and its notice, which goes to the application's owner (the bell and
 * `DECISION_NOTICE`), appealable once. Reactivating lifts it and tells them.
 *
 * Requests to join the beta (U15, migration 0073): the pending queue, approving (into the beta,
 * like adding by hand) and rejecting, each with its bell for the person; admins only, like the
 * list. In the staff log as `bot_beta_request_approve` and `bot_beta_request_reject`, on the
 * account.
 *
 * Everything goes to the staff log with its own actions (migration 0072): `bot_developer_add`
 * and `bot_developer_remove` (`target_type = 'user'`, the account), and `application_view`,
 * `application_suspend` and `application_unsuspend` (`target_type = 'application'`).
 */
import {
  ErrorCode,
  addBotDeveloperSchema,
  BOT_DEVELOPER_NOTE_MAX_LENGTH,
  rejectBotBetaRequestSchema,
  rejectVerificationSchema,
  snowflakeSchema,
  suspendApplicationSchema,
  unsuspendApplicationSchema,
  type AdminApplication,
  type AdminBotBetaRequestPage,
  type AdminBotDeveloperPage,
  type AdminVerificationRequestPage,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  approveVerification,
  listPendingVerifications,
  rejectVerification,
} from '../app-verification.js';
import {
  addBotDeveloper,
  adminApplication,
  adminApplicationsOf,
  applicationRowForStaff,
  listBotDevelopers,
  removeBotDeveloper,
  suspendApplication,
  unsuspendApplication,
  userIdByUsername,
} from '../applications.js';
import {
  claimBetaRequestForApproval,
  listPendingBetaRequests,
  pendingBetaRequest,
  rejectBetaRequest,
  reopenBetaRequest,
  tellRequester,
} from '../bot-beta-requests.js';
import { ApiError } from '../errors.js';
import { recordStaffAction, requireStaff } from '../staff.js';

const listQuery = z.object({ before: snowflakeSchema.optional() });
const verificationQuery = z.object({ after: z.iso.datetime().optional() });
const userParams = z.object({ userId: snowflakeSchema });
const requestParams = z.object({ requestId: snowflakeSchema });
/** The internal id or the compatible one (`fromAnyId`, docs/12 11.1): both fit in a bigint. */
const applicationParams = z.object({ applicationId: snowflakeSchema });

export function registerAdminApplicationRoutes(app: FastifyInstance): void {
  // --- The beta's list ---

  app.get('/api/admin/v1/bot-developers', async (request): Promise<AdminBotDeveloperPage> => {
    await requireStaff(request, { admin: true });
    const { before } = listQuery.parse(request.query);
    return listBotDevelopers(before === undefined ? undefined : BigInt(before));
  });

  app.post('/api/admin/v1/bot-developers', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const body = addBotDeveloperSchema.parse(request.body);
    const userId =
      body.userId === undefined ? await userIdByUsername(body.username ?? '') : BigInt(body.userId);
    const { note } = body;
    const { developer } = await addBotDeveloper(userId, note, me.userId);
    await recordStaffAction({
      staffId: me.userId,
      action: 'bot_developer_add',
      targetType: 'user',
      targetId: userId,
      // Stored keys (`staff_audit_log.details`): see the notes.
      details: { note },
    });
    return reply.status(201).send(developer);
  });

  /** Out of the beta: their applications are suspended at once (their tokens stop working). */
  app.delete('/api/admin/v1/bot-developers/:userId', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { userId } = userParams.parse(request.params);
    if (!(await removeBotDeveloper(BigInt(userId)))) {
      throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    }
    await recordStaffAction({
      staffId: me.userId,
      action: 'bot_developer_remove',
      targetType: 'user',
      targetId: BigInt(userId),
    });
    return reply.status(204).send();
  });

  // --- Requests to join the beta (U15): admins, like the list ---

  /** The pending ones, newest first. */
  app.get('/api/admin/v1/bot-beta-requests', async (request): Promise<AdminBotBetaRequestPage> => {
    await requireStaff(request, { admin: true });
    const { before } = listQuery.parse(request.query);
    return listPendingBetaRequests(before === undefined ? undefined : BigInt(before));
  });

  /**
   * Approving: into the beta like adding them by hand (what they want to build is the note),
   * and the person hears it in their bell. 409 `4096` if it's already decided.
   */
  app.post('/api/admin/v1/bot-beta-requests/:requestId/approve', async (request) => {
    const me = await requireStaff(request, { admin: true });
    const { requestId } = requestParams.parse(request.params);
    const row = await pendingBetaRequest(BigInt(requestId));
    const note = row.text.slice(0, BOT_DEVELOPER_NOTE_MAX_LENGTH);
    // The request first (409 if a rejection or another approval got there first), then the list.
    await claimBetaRequestForApproval(row, me.userId);
    let developer;
    try {
      ({ developer } = await addBotDeveloper(row.userId, note, me.userId));
    } catch (error) {
      await reopenBetaRequest(row);
      throw error;
    }
    await tellRequester(row.userId, 'approved');
    await recordStaffAction({
      staffId: me.userId,
      action: 'bot_beta_request_approve',
      targetType: 'user',
      targetId: row.userId,
      details: { request: row.id.toString() },
    });
    return developer;
  });

  /** Rejecting, with an optional reason the person reads. They can ask again in 30 days. */
  app.post('/api/admin/v1/bot-beta-requests/:requestId/reject', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { requestId } = requestParams.parse(request.params);
    const { reason } = rejectBotBetaRequestSchema.parse(request.body ?? {});
    const row = await pendingBetaRequest(BigInt(requestId));
    await rejectBetaRequest(row, me.userId, reason);
    await recordStaffAction({
      staffId: me.userId,
      action: 'bot_beta_request_reject',
      targetType: 'user',
      targetId: row.userId,
      reason: reason ?? undefined,
      details: { request: row.id.toString() },
    });
    return reply.status(204).send();
  });

  // --- Verifying bots (Klang 0.0.28, D.10): admins, like the beta ---

  /** The pending requests, oldest first (`applications_verification_pending_idx`). */
  app.get(
    '/api/admin/v1/application-verifications',
    async (request): Promise<AdminVerificationRequestPage> => {
      await requireStaff(request, { admin: true });
      const { after } = verificationQuery.parse(request.query);
      return listPendingVerifications(after === undefined ? undefined : new Date(after));
    },
  );

  /**
   * Approving: verified, its cap goes to `VERIFIED_BOT_GUILD_LIMIT`, the intents its request
   * explains are reviewed, its bot gets the mark, and the owner hears it. 409 `4113` if it isn't
   * pending (someone decided first, or it was never asked). For a bot already verified (Klang
   * 0.0.30), only its intents: it keeps the date it was verified.
   */
  app.post('/api/admin/v1/applications/:applicationId/verification/approve', async (request) => {
    const me = await requireStaff(request, { admin: true });
    const { applicationId } = applicationParams.parse(request.params);
    const row = await applicationRowForStaff(BigInt(applicationId));
    const updated = await approveVerification(row);
    await recordStaffAction({
      staffId: me.userId,
      action: 'application_verification_approve',
      targetType: 'application',
      targetId: row.id,
      details: {
        owner: row.ownerId.toString(),
        guildLimit: updated.guildLimit,
        flags: updated.flags,
        // Klang 0.0.30: a review of the intents of a bot that was already verified.
        ...(row.verifiedAt === null ? {} : { intentsOnly: true }),
      },
    });
    return adminApplication(row.id);
  });

  /**
   * Rejecting, with a reason of the list (`VERIFICATION_REJECTION_REASONS`) and, optionally, a
   * note the owner reads. They can fix it and ask again. 409 `4113` if it isn't pending.
   */
  app.post('/api/admin/v1/applications/:applicationId/verification/reject', async (request) => {
    const me = await requireStaff(request, { admin: true });
    const { applicationId } = applicationParams.parse(request.params);
    const body = rejectVerificationSchema.parse(request.body);
    const row = await applicationRowForStaff(BigInt(applicationId));
    await rejectVerification(row, body);
    await recordStaffAction({
      staffId: me.userId,
      action: 'application_verification_reject',
      targetType: 'application',
      targetId: row.id,
      reason: body.note ?? undefined,
      // Stored keys (`staff_audit_logs.details`): the portal reads `reason` and `note` back
      // (`latestRejections`, app-verification.ts).
      details: {
        owner: row.ownerId.toString(),
        reason: body.reason,
        note: body.note,
        ...(row.verifiedAt === null ? {} : { intentsOnly: true }),
      },
    });
    return adminApplication(row.id);
  });

  // --- Applications ---

  /** An account's applications (deleted ones too): its page in the panel. */
  app.get('/api/admin/v1/users/:userId/applications', async (request) => {
    await requireStaff(request);
    const { userId } = userParams.parse(request.params);
    return adminApplicationsOf(BigInt(userId));
  });

  /** One application, by either id: its owner and its servers. Also from a bot account's page. */
  app.get(
    '/api/admin/v1/applications/:applicationId',
    async (request): Promise<AdminApplication> => {
      const me = await requireStaff(request);
      const { applicationId } = applicationParams.parse(request.params);
      const application = await adminApplication(BigInt(applicationId));
      await recordStaffAction({
        staffId: me.userId,
        action: 'application_view',
        targetType: 'application',
        targetId: BigInt(application.id),
      });
      return application;
    },
  );

  /**
   * Suspending: a decision with a reason of the catalog (docs/18). The token stops working at
   * once, the bot stays in its servers, silent, and the owner gets the notice.
   */
  app.post('/api/admin/v1/applications/:applicationId/suspend', async (request) => {
    const me = await requireStaff(request);
    const { applicationId } = applicationParams.parse(request.params);
    const body = suspendApplicationSchema.parse(request.body);
    const row = await applicationRowForStaff(BigInt(applicationId));
    const decision = await suspendApplication(row, {
      staffId: me.userId,
      reasonCode: body.reasonCode,
      statement: body.statement,
      internalNote: body.internalNote,
      automatedDetection: body.automatedDetection,
      reportId: body.reportId === undefined ? undefined : BigInt(body.reportId),
      evidenceConfirmed: body.evidenceConfirmed,
      authorityNotice: body.authorityNotice,
      authorityReference: body.authorityReference,
    });
    await recordStaffAction({
      staffId: me.userId,
      action: 'application_suspend',
      targetType: 'application',
      targetId: row.id,
      reason: body.internalNote,
      details: {
        decision: decision.id.toString(),
        reasonCode: decision.reasonCode,
        treatment: decision.treatment,
        owner: row.ownerId.toString(),
        report: body.reportId ?? null,
      },
    });
    return adminApplication(row.id);
  });

  /** Reactivating: its decision is lifted and the owner is told; the same token works again. */
  app.post('/api/admin/v1/applications/:applicationId/unsuspend', async (request) => {
    const me = await requireStaff(request);
    const { applicationId } = applicationParams.parse(request.params);
    const { reason } = unsuspendApplicationSchema.parse(request.body);
    const row = await applicationRowForStaff(BigInt(applicationId));
    const decisionId = await unsuspendApplication(row, me.userId, me.role);
    await recordStaffAction({
      staffId: me.userId,
      action: 'application_unsuspend',
      targetType: 'application',
      targetId: row.id,
      reason,
      details: { decision: decisionId?.toString() ?? null },
    });
    return adminApplication(row.id);
  });
}
