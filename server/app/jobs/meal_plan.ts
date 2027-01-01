import cron from "node-cron";
import db from "@/services/db";
import { send_push_notification_to_user_devices } from "@/services/push";
import { get_meal_plan } from "@/routes/user/meal_plan";
import { MealType } from "@/types/meal_plan.types";

/** When a meal is, in hours of the user's day. The app shows these too (MEAL_HOURS). */
export const MEAL_HOURS: Record<MealType, number> = { breakfast: 8, lunch: 12, dinner: 18 };

/**
 * How late a reminder can still go out. Longer than the 5 minutes between two runs, for slow
 * ones and restarts, but short, so that planning a meal at the last moment doesn't remind of it.
 */
const WINDOW_MINUTES = 10;
const NOTE_PREVIEW_MAX = 180;

/** Whether the reminder of this meal has to go out now. Throws on an unknown timezone. */
export const is_meal_reminder_due = (
    plan_date: string,
    meal_type: MealType,
    hours_before: number,
    timezone: string,
    now = new Date()
): boolean => {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
    }).formatToParts(now);
    const part = (type: string) => parts.find((p) => p.type === type)!.value;

    if (`${part("year")}-${part("month")}-${part("day")}` !== plan_date) return false;

    const late = Number(part("hour")) * 60 + Number(part("minute")) - (MEAL_HOURS[meal_type] - hours_before) * 60;
    return late >= 0 && late < WINDOW_MINUTES;
};

export const send_due_meal_reminders = async (now = new Date()): Promise<void> => {
    // A day around the UTC date covers "today" in every timezone
    const result = await db.query(
        `SELECT
            s.id,
            s.meal_type,
            d.user_sub,
            d.plan_date::text AS plan_date,
            ns.timezone,
            ns.meal_plan_reminder_hours AS hours
         FROM meal_plan_slot s
         JOIN meal_plan_day d ON d.id = s.meal_plan_day_id
         JOIN notification_settings ns ON ns.user_sub = d.user_sub
         WHERE ns.meal_plan_reminder_hours IS NOT NULL
           AND s.reminder_sent_at IS NULL
           AND d.plan_date BETWEEN ($1::timestamptz AT TIME ZONE 'UTC')::date - 1
                               AND ($1::timestamptz AT TIME ZONE 'UTC')::date + 1`,
        [now]
    );

    for (const row of result.rows) {
        // One user's bad timezone or push token must not stop the others
        try {
            if (!is_meal_reminder_due(row.plan_date, row.meal_type, row.hours, row.timezone, now)) continue;

            const [day] = await get_meal_plan(row.user_sub, row.plan_date, row.plan_date);
            const slot = day?.slots.find((item) => item.meal_type === row.meal_type);
            const body = slot?.note ?? slot?.post?.dish_name ?? slot?.cart?.name;
            if (!slot || !body) continue;   // nothing is planned in it

            // Taken before it is sent, so that it never goes out twice
            const claimed = await db.query(
                `UPDATE meal_plan_slot SET reminder_sent_at = NOW()
                 WHERE id = $1 AND reminder_sent_at IS NULL`,
                [row.id]
            );
            if (!claimed.rowCount) continue;

            await send_push_notification_to_user_devices({
                receiver_sub: row.user_sub,
                title: `Time for ${row.meal_type} 🍽️`,
                body: body.length > NOTE_PREVIEW_MAX ? `${body.slice(0, NOTE_PREVIEW_MAX).trimEnd()}…` : body,
                collapse_key: `meal-plan-${row.id}`,
                data: { type: "meal_plan_reminder", date: row.plan_date, meal_type: row.meal_type },
            });
        } catch (err) {
            console.error("[automated]=>meal_plan_reminder_failed", { slot_id: row.id, err });
        }
    }
};

/** Reminds users of the meals they planned, as many hours before as they chose. */
export const send_push_noti_meal_plan = () => {
    cron.schedule("*/5 * * * *", async () => {
        try {
            await send_due_meal_reminders();
        } catch (e) {
            console.error(`[automated]=>meal_plan_reminder_error_${e}`);
        }
    });
};
