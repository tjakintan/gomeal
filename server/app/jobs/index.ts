import { send_push_missed_message, send_push_missed_group_message, send_push_noti_cooking_reminder, send_push_noti_trending, send_push_noti_we_think_youll_like, send_push_noti_streak_reminder, send_push_noti_leaderboard_progress, cleanup_notification } from "./noti";
import { send_push_noti_meal_plan } from "./meal_plan";

export const jobs = () => {
    cleanup_notification();
    send_push_noti_cooking_reminder();
    send_push_noti_trending();
    send_push_missed_message();
    send_push_missed_group_message();
    send_push_noti_we_think_youll_like();
    send_push_noti_streak_reminder();
    send_push_noti_leaderboard_progress();
    send_push_noti_meal_plan();
}