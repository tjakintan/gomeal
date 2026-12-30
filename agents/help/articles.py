"""How the app works, for people who are stuck. Written from the screens of the mobile app: when a
button or setting there moves, change it here too.

Rewards are not in here, get_reward_rules has the real numbers. The name of the app is never used.
"""

SUPPORT = "Open the menu by swiping right, then Settings > Help & Support > Email to reach the team."
TOUR = ("Swipe right for the menu, tap Settings, then Help & Support, then Replay tour. The tips then show "
        "again on every screen, one by one, when it is opened.")

ARTICLES = {
    "getting_around": (
        "The bar at the bottom has Feed, Inbox, ChefNex, Profile and Rank.",
        "Swipe right on any of them for the menu: Post, Discover, Notifications, Avatar, Grocery, "
        "Account and Settings.",
        "At the top are + to make a post, the compass to search, and the bell for notifications.",
        "On a dish in the feed: tap the counts for its stats, the name or description for the recipe, "
        "and the cook's name for their profile. Hold the dish to share, download or report it.",
        "How to's, at the bottom of the menu, opens the guides on the website.",
    ),
    "getting_help": (
        TOUR,
        "The tips point at the real buttons: tap Next to go on, or Skip to leave the tips of that screen. "
        "To see them for making a post, tap + after Replay tour. For a recipe, open a dish.",
        "The ? at the bottom while making a post opens a guide with pictures.",
        "In Settings > Help & Support, ChefNex answers questions about the app and Email reaches the "
        "team.",
    ),
    "making_a_post": (
        "Tap + at the top. Then go through the sections with the arrow at the bottom: photo or video, "
        "info, ingredients, steps, dietary and nutrition.",
        "Ingredients: tap the search and pick one. Tap + for the quantity, and tap the unit to switch "
        "between g, kg, oz, lb, ml and l.",
        "Steps: tap the empty box to start. The clock sets a timer and the camera adds a photo.",
        "The check at the end stays grey until there is a photo or video, a name, at least one "
        "ingredient and at least one written step.",
        "A video can be up to 15 minutes, a post can have up to 10 steps.",
        "At the bottom, the camera takes a new photo or video, the round arrow starts over, the back arrow "
        "goes back a section, and the ? shows a guide with pictures.",
        "ChefNex offers to fill in the post after the photo is picked, once per post.",
        "A new post is reviewed first. It shows up, and its reward is paid, once it is approved.",
    ),
    "deleting_a_post": (
        "Open Profile in the bottom bar, scroll to Posts, and tap the trash icon on the post.",
        "Right after deleting, a message offers to undo it.",
        "A post cannot be edited. Delete it and post it again.",
        "Deleting a post takes back the XP it earned. Bread stays.",
    ),
    "removed_post": (
        "A post that breaks the rules is removed. The notification about it gives the reason.",
        "Someone who thinks that was a mistake can contact the team.",
    ),
    "cooking": (
        "Tap the name of a dish to open it, and swipe the sheet up for the ingredients and steps.",
        "The + next to an ingredient puts it on a grocery list. The star saves the dish.",
        "Saved, liked and cooked dishes are in Profile in the bottom bar, under Posts.",
        "Tap a timer to start it. Tap a step to check it off.",
        "Once every step is checked off, the pot at the top marks the dish as cooked.",
    ),
    "searching": (
        "Tap the compass at the top, or Discover in the menu, and type a dish or a person.",
        "Hold a dish in the results for more options.",
    ),
    "videos": (
        "In a video: swipe up for the next one, tap the name to open the recipe, and swipe left to see "
        "who made it.",
    ),
    "using_chefnex": (
        "Tap ChefNex in the bottom bar and type a question about food. + adds a photo or video, and the "
        "microphone starts a spoken conversation.",
        "The three dots at the top right have New chat, History and Scan food. To delete a chat, swipe it "
        "to the right in History.",
        "On a dish in the feed, the ChefNex button asks about that dish.",
    ),
    "food_scanner": (
        "Tap ChefNex in the bottom bar, then the picture that says to analyze food, or Scan food behind the "
        "three dots.",
        "Point the camera at food to find its ingredients. From there it can be posted, scanned again, or "
        "used to find similar dishes.",
        "It needs permission to use the camera.",
    ),
    "rank": (
        "Tap Rank in the bottom bar. It shows the progress to the next badge, the top cooks and the full "
        "ranking. Tap a cook to see their profile, or search for one.",
        "The help button there explains how to earn XP and bread.",
    ),
    "grocery_lists": (
        "Swipe right for the menu and tap Grocery. Tap + to start a list. Its name needs at least 3 "
        "letters.",
        "In a list: search to add an ingredient, tap the circle to check it off, and tap a store to "
        "look for it there. Prices are only right when the quantity and unit are.",
        "The pencil renames the list and removes items. To delete a list, swipe it to the right.",
        "ChefNex can also make and fill a list when asked.",
    ),
    "profile_and_avatar": (
        "Banner, bio, website, color and favorite category: Profile in the bottom bar.",
        "Name, profile name and birthday: swipe right for the menu, then Account > Update, and tap the "
        "check to save.",
        "Avatar: swipe right for the menu, then Avatar, and tap the check to save.",
        "The email address cannot be changed in the app. Contact the team about that.",
    ),
    "messages": (
        "Open Inbox and tap the search button to find someone, or tap the paper plane on a profile.",
        "+ sends a photo, sticker, file or voice message.",
        "To delete a chat, swipe it to the right in the Inbox.",
    ),
    "notifications": (
        "Settings > Notifications turns likes, messages, cooks and stars on or off, and sets a daily "
        "reminder to cook.",
        "When nothing arrives at all, notifications may be off for the app in the settings of the "
        "phone.",
        "To delete a notification, swipe it to the right.",
    ),
    "appearance_and_feed": (
        "Light or dark theme, accent color and vibration: Settings > App Settings.",
        "When videos play by themselves, and colors in the feed: Settings > Feed Controls.",
        "Diets and calories of the dishes in the feed: Settings > Food Preferences. When the feed is "
        "empty, these filters may be too strict.",
    ),
    "blocking_and_reporting": (
        "Block or report someone with the three dots on their profile or in the chat with them.",
        "Report a dish by holding it in the feed, or at the bottom of its recipe.",
        "Unblock someone: swipe right for the menu, then Account > Blocked.",
    ),
    "account_and_privacy": (
        "Log out: Settings > Logout.",
        "Delete the account: Settings > Delete Account. It is deactivated at once. Its data may be "
        "kept for up to 30 days before it is deleted for good.",
        "The privacy policy is at the bottom of the menu.",
        "There is no password: signing in works with Apple, Google or a code sent by email. Look in "
        "the spam folder when the code does not arrive, or ask for a new one after a minute.",
    ),
    "something_is_broken": (
        "First check the internet connection, then close the app completely and open it again.",
        "Pull down on the feed, inbox, profile or rank to load it again.",
        "Install the newest version from the store.",
        "Camera, photos, microphone and notifications each need permission, in the settings of the "
        "phone.",
        "If it still happens, the team needs to know what was tapped, what happened, and which phone "
        "it is.",
    ),
}
