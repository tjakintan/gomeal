import { PlaceFilter } from "@/types/restaurant.types";

/**
 * How each filter of the app is searched at Amazon Location. Where it has an id for the category or
 * the food, that is used. The others are searched by their words, which then have to be in the name.
 */
const categories = (...ids: string[]): PlaceFilter => ({ categories: ids });
const foods = (...ids: string[]): PlaceFilter => ({ foods: ids });
const words = (...texts: string[]): PlaceFilter => ({ words: texts });

const TYPES: Record<string, PlaceFilter> = {
    "bar": categories("bar_or_pub", "cocktail_lounge", "beer_garden"),
    "fast-food": categories("fast_food"),
    "fast-casual": words("fast casual"),
    "casual-dining": categories("casual_dining"),
    "fine-dining": categories("fine_dining"),
    "family-restaurant": { ...categories("family_restaurant"), ...words("family") },
    "buffet": words("buffet"),
    "cafe": categories("coffee_shop", "cafeteria"),
    "bistro": { ...categories("bistro"), ...foods("bistro") },
    "brasserie": words("brasserie"),
    "diner": words("diner"),
    "steakhouse": foods("steak_house"),
    "seafood-restaurant": foods("seafood"),
    "pizzeria": foods("pizza"),
    "sushi-bar": foods("japanese-sushi", "japanese-sushi_train"),
    "ramen-shop": { ...foods("japanese-ramen"), ...words("ramen") },
    "korean-bbq-restaurant": words("korean bbq"),
    "hot-pot-restaurant": { ...foods("chinese-hot_pot", "japanese-shabushabu"), ...words("hot pot") },
    "tapas-bar": foods("spanish-tapas"),
    "gastropub": { ...foods("brewpub"), ...words("gastropub") },
    "bar-and-grill": { ...foods("grill"), ...words("bar grill") },
    "bakery": categories("bakery_and_baked_goods_store"),
    "dessert-shop": { ...categories("sweet_shop", "doughnut_shop"), ...foods("pastries", "ice_cream") },
    "ice-cream-shop": foods("ice_cream"),
    "juice-bar": words("juice"),
    "tea-house": categories("tea_house"),
    "sandwich-shop": foods("sandwich"),
    "delicatessen": categories("deli"),
    "food-truck": words("food truck"),
    "food-hall": words("food hall"),
    "food-court": words("food court"),
    "ghost-kitchen": words("ghost kitchen"),
    "cloud-kitchen": words("cloud kitchen"),
    "catering": categories("catering_and_other_food_services"),
    "takeout-restaurant": categories("take_out_and_delivery_only"),
    "delivery-only-restaurant": categories("take_out_and_delivery_only"),
    "breakfast-and-brunch-restaurant": foods("breakfast", "brunch"),
    "rotisserie": words("rotisserie"),
    "vegetarian-restaurant": foods("vegetarian"),
    "vegan-restaurant": foods("vegan"),
    "organic-restaurant": foods("organic", "natural/healthy"),
    "farm-to-table-restaurant": words("farm table"),
};

const CUISINES: Record<string, PlaceFilter> = {
    // African
    "nigerian": words("nigerian"),
    "ghanaian": words("ghanaian"),
    "ethiopian": foods("ethiopian"),
    "eritrean": words("eritrean"),
    "moroccan": foods("moroccan"),
    "senegalese": words("senegalese"),
    "south-african": foods("south_african"),
    "somali": words("somali"),
    "kenyan": words("kenyan"),
    "egyptian": foods("egyptian"),
    "cameroonian": words("cameroonian"),
    "congolese": words("congolese"),
    // Asian
    "chinese": foods("chinese"),
    "japanese": foods("japanese"),
    "korean": foods("korean"),
    "thai": foods("thai"),
    "vietnamese": foods("vietnamese"),
    "filipino": foods("filipino"),
    "indonesian": foods("indonesian"),
    "malaysian": foods("malaysian"),
    "singaporean": foods("singaporean"),
    "taiwanese": foods("chinese-taiwanese"),
    "cambodian": foods("cambodian"),
    "burmese": foods("burmese"),
    "indian": foods("indian"),
    "pakistani": foods("pakistani"),
    "bangladeshi": { ...foods("indian-bengali"), ...words("bangladeshi") },
    "sri-lankan": foods("sri_lankan"),
    "nepalese": words("nepal"),
    // European
    "italian": foods("italian"),
    "french": foods("french"),
    "spanish": foods("spanish"),
    "greek": foods("greek"),
    "german": foods("german"),
    "british": foods("british_isles"),
    "portuguese": foods("portuguese"),
    "turkish": foods("turkish"),
    "russian": foods("russian"),
    "polish": foods("polish"),
    "ukrainian": foods("ukrainian"),
    "irish": foods("irish"),
    "scandinavian": foods("scandinavian", "swedish", "norwegian", "danish"),
    "hungarian": foods("hungarian"),
    "dutch": foods("dutch"),
    // Middle Eastern
    "lebanese": foods("lebanese"),
    "persian": words("persian"),
    "israeli": words("israeli"),
    "syrian": words("syrian"),
    "iraqi": words("iraqi"),
    "yemeni": foods("yemeni"),
    "palestinian": words("palestinian"),
    "saudi-arabian": words("saudi"),
    // North American
    "american": foods("american"),
    "mexican": foods("mexican"),
    "canadian": foods("canadian"),
    "cajun": foods("american-cajun"),
    "creole": foods("american-creole"),
    "tex-mex": { ...foods("american-southwestern"), ...words("tex mex") },
    "southern": { ...foods("american-southern"), ...words("southern") },
    "soul-food": foods("american-soul_food"),
    "hawaiian": foods("hawaiian/polynesian"),
    "native-american": foods("american-native_american"),
    // Central and South American
    "brazilian": foods("brazilian"),
    "peruvian": foods("peruvian"),
    "colombian": words("colombian"),
    "argentine": foods("argentinean"),
    "venezuelan": foods("venezuelan"),
    "chilean": foods("chilean"),
    "ecuadorian": words("ecuadorian"),
    "bolivian": words("bolivian"),
    "cuban": foods("cuban"),
    "puerto-rican": words("puerto rican"),
    "dominican": words("dominican"),
    "jamaican": words("jamaican"),
    "haitian": words("haitian"),
    "trinidadian": words("trinidad"),
    // Other
    "mediterranean": foods("mediterranean"),
    "caribbean": foods("caribbean"),
    "latin-american": foods("latin_american"),
    "fusion": foods("fusion"),
    "vegetarian": foods("vegetarian"),
    "vegan": foods("vegan"),
    "barbecue": foods("american-barbecue/southern"),
    "seafood": foods("seafood"),
    "contemporary": words("contemporary"),
    "international": foods("international"),
};

export const FILTERS = { type: TYPES, cuisine: CUISINES };
export type FilterKind = keyof typeof FILTERS;

export type NamedFilter = { key: string; filter: PlaceFilter };

/** undefined: not asked for. null: there is no such filter. */
export const get_filter = (kind: FilterKind, value: unknown): NamedFilter | null | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !Object.keys(FILTERS[kind]).includes(value)) return null;
    return { key: `${kind}:${value}`, filter: FILTERS[kind][value] };
};
