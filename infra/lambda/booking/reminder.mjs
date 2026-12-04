// One-time EventBridge Scheduler schedules that fire the booking Lambda 1 hour before a call.
// Payload: { action: 'reminder', bookingId, start }. Failures are logged and never thrown:
// a saved booking must not fail because its reminder could not be scheduled.
export const REMINDER_LEAD_MIN = 60;
export const scheduleName = (bookingId) => `ace-rem-${bookingId}`;
const atExpr = (ms) => `at(${new Date(ms).toISOString().slice(0, 19)})`; // UTC, no zone suffix
export function createScheduler({ client, CreateScheduleCommand, DeleteScheduleCommand, env = process.env }) {
  const group = () => env.REMINDER_SCHEDULE_GROUP || 'ace-booking-reminders';
  const roleArn = () => env.REMINDER_SCHEDULER_ROLE_ARN || '';
  const targetArn = () => env.REMINDER_TARGET_ARN || 'arn:aws:lambda:us-east-1:463470937777:function:ACE-BookingHandler';
  return {
    /** Returns true when a schedule was created. Skips when the call starts less than 1 hour from now. */
    async create(b, nowMs) {
      const startMs = Date.parse(b.start);
      if (startMs - nowMs < REMINDER_LEAD_MIN * 60000) return false;
      if (!roleArn()) { console.error('reminder not scheduled: REMINDER_SCHEDULER_ROLE_ARN is not set'); return false; }
      try {
        await client.send(new CreateScheduleCommand({ Name: scheduleName(b.id), GroupName: group(),
          ScheduleExpression: atExpr(startMs - REMINDER_LEAD_MIN * 60000), ScheduleExpressionTimezone: 'UTC',
          FlexibleTimeWindow: { Mode: 'OFF' }, ActionAfterCompletion: 'DELETE',
          Target: { Arn: targetArn(), RoleArn: roleArn(), Input: JSON.stringify({ action: 'reminder', bookingId: b.id, start: b.start }) } }));
        return true;
      } catch (e) { console.error('reminder schedule create failed:', e.message); return false; }
    },
    async remove(b) {
      try { await client.send(new DeleteScheduleCommand({ Name: scheduleName(b.id), GroupName: group() })); return true; }
      catch (e) { if (e?.name !== 'ResourceNotFoundException') console.error('reminder schedule delete failed:', e.message); return false; }
    },
  };
}
