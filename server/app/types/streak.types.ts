export interface UserStreak {
    user_sub: string;

    current_streak: number;
    longest_streak: number;

    last_activity_date: string | null;
    total_active_days: number;

    timezone: string;// IANA timezone name, decides what "today" means for this user
    
    created_at: string;
    updated_at: string;
}

export interface UserStreakDay {
    id: number;

    user_sub: string;
    activity_date: string;

    post_id: number | null;

    created_at: string;
}

export interface UserStreakResponse {
    streak: UserStreak;
    completed_today: boolean;
    pending_today?: boolean;
}

export interface StreakUpdateResponse {
    current_streak: number;
    longest_streak: number;
    total_active_days: number;

    activity_date: string;
    already_completed_today: boolean;

    milestone_reached?: number | null;
    reward?: StreakRewardGranted | null;
}

export interface StreakRewardGranted {
    milestone: number;
    xp: number;
    bread: number;
}