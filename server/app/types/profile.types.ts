import { Avatar, BadgeLevel } from "@/types/user.types";
import { UserActionedPostsType } from "@/types/feed.types";

export type UserCursor = {
    sub: string;
};

export type UserPagination = {
    cursor: UserCursor | null;
    limit: number;
};

export type UserPage = {
    users: UltraMinimumProfile[];
    hasMore: boolean;
    nextCursor: UserCursor | null;
};

export type LeaderboardEntry = {
    sub: string;
    rank: number;
    avatar: Avatar;
    first_name: string;
    last_name: string;
    profile_name: string;
    xp: number;
    level: number;
    badge: BadgeLevel;
    bread: number;
    tag_color?: string | null;
};

export type Profile = {
    sub: string;
    email: string;
    age: number;
    profile_name: string;
    bio?: string | null;
    website?: string | null;
    firstName?: string;
    lastName?: string;
    avatar?: Avatar;
    tag_color?: string | null;
    profile_img_url?: string | null;
    level: number;
    xp: number;
    badge: BadgeLevel;
    bread: number;
    date_joined: string;
    favorite_food?: string;
};

export type UpdateUserProfile = {
    profile_name?: string;
    firstName?: string;
    lastName?: string;
    dob?: string;
    bio?: string;
    website?: string;
    avatar?: Avatar;
    profile_img_url?: string | null;
    tag_color?: string;
    favorite_food?: string;
};

export type MinimumProfile = {
    sub: string;
    badge: BadgeLevel;
    avatar: Avatar;
    profile_name: string;
    firstName?: string;
    lastName?: string;
    dob?: string | null;
    bio?: string | null;
    website?: string | null;
    profile_img_url?: string | null;
    tag_color?: string | null;
    level?: number; 
    xp?: number;
    favorite_food?: string;
};

export type UltraMinimumProfile = {
    sub: string;
    badge: BadgeLevel;
    avatar: Avatar;
    xp?: number;
    profile_name: string;
    firstName?: string;
    lastName?: string;
    profile_img_url?: string | null;
};

export type ProfileStats = {
    num_posts: number;
    num_likes: number;
    num_cooks: number;
    num_stars: number;
    num_shares: number;
};

export type ProfileActivity = UserActionedPostsType;

export type ProfileCard = {
    sub: string;
    profile_name: string;
    avatar?: Avatar;
    profile_img_url?: string | null;
    level: number;
    badge: BadgeLevel;
    num_posts: number;
};

export type ProfileResponse = {
    profile: Profile;
    stats: ProfileStats;
    activity: ProfileActivity;
    global_rank?: number;
};

export type ProfilePreviewPost = {
    post_id: number;
    media_type: string;
    thumbnail_url: string | null;
};

export type ProfilePreview = {
    sub: string;
    profile_name: string;
    firstName: string;
    lastName: string;
    profile_img_url: string | null;
    posts: ProfilePreviewPost[];
};