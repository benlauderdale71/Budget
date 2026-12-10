export function categoryWords(value: string): string {
  return value.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f'’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

export function merchantText(value: string): string {
  return categoryWords(value).replace(
    /^(?:(?:purchase authorized on \d{1,2} \d{1,2}|bill payment card purchase|ach (?:withdrawal|deposit) company|ach withdrawal|ach deposit|payment to|pos(?: debit)?|debit card|checkcard|check card|card purchase|purchase|point of sale|recurring(?: card)?|ach(?: debit| credit)?|web ach|orig co name|visa|mastercard|sq|tst|toast|sp|shopify|paypal|pp)\s+)+/,
    "",
  ).replace(/^\d{4}\s+/, "").replace(/\s+(?:store\s+)?\d{3,}(?:\s.*)?$/, "");
}

export type CategorySignal = {
  names: readonly string[];
  labels: RegExp;
  merchant: RegExp;
};

// Specific categories precede broad ones. Names are checked in order against the user's active plan.
export const fuelSignal: CategorySignal = {
  names: ["fuel", "gas", "gas fuel", "gasoline", "auto fuel", "gas and fuel", "gas stations", "transportation", "transport"],
  labels: /^(?:gasoline|fuel|auto fuel|gas stations?|transportation gas)$/,
  merchant: /\b(?:vehicle fuel|gasoline|pay at (?:the )?pump)\b|^(?:shell(?: oil| service| gasoline)?|chevron|exxon(?:mobil)?|mobil|bp|texaco|marathon(?: petroleum| fuel| gas)?(?=$| \d)|murphy (?:usa|express)|sunoco|valero|citgo|arco|quiktrip|racetrac|speedway|pilot travel center|loves travel stop)\b/,
};

export const categorySignals: readonly CategorySignal[] = [
  fuelSignal,
  {
    names: ["fast food", "restaurants", "dining out", "dining", "eating out", "restaurants dining", "food dining", "food and drink", "fun"],
    labels: /^(?:fast food|food and drink fast food)$/,
    merchant: /^(?:mcdonalds|burger king|taco bell|jacks family restaurants?|jacks|chick fil a|wendys|arbys|subway|jersey mikes|jimmy johns|firehouse subs|sonic(?: drive in)?|dairy queen|hardees|whataburger|cook out|zaxbys|popeyes|kfc|raising canes|checkers|rallys|chipotle|wingstop|five guys|bojangles|krystal|panda express|culvers|auntie annes|slim chickens|captain ds|freddys|steak n shake|shake shack|cookout)\b/,
  },
  {
    names: ["coffee", "coffee shops", "restaurants", "dining out", "dining", "eating out", "food dining", "food and drink", "fun"],
    labels: /^(?:coffee|coffee shops?|food and drink coffee)$/,
    merchant: /^(?:starbucks|dunkin|scooters coffee|dutch bros|7 brew|caribou coffee|peets coffee)\b|\b(?:coffee roasters|coffee shop|coffee house|coffeehouse|espresso bar)\b/,
  },
  {
    names: ["groceries", "grocery", "grocery stores", "food groceries", "grocery and food", "supermarkets"],
    labels: /^(?:groceries|grocery stores?|supermarkets?|food and drink groceries|food groceries)$/,
    merchant: /^(?:aldi|publix|kroger|foodland|piggly wiggly|whole foods|trader joes|food lion|winn dixie|safeway|lidl|h e b|heb|albertsons|sprouts|wegmans|meijer|grocery outlet|fresh market|the fresh market|save a lot|iga|harps food|instacart|shipt|fresh value|mitchell grocery|food city)\b|\b(?:grocery|groceries|supermarket|produce market|farmers market)\b/,
  },
  {
    names: ["dining out", "restaurants", "dining", "eating out", "restaurants dining", "food dining", "food and drink", "fast food", "fun"],
    labels: /^(?:restaurants?|dining(?: out)?|food and drink restaurants?|food and drink(?: other food and drink)?|food dining|delivery takeout)$/,
    merchant: /^(?:doordash|uber eats|grubhub|postmates|seamless|dominos|pizza hut|papa johns|little caesars|olive garden|longhorn steakhouse|texas roadhouse|cracker barrel|waffle house|applebees|chilis|outback steakhouse|tropical smoothie|panera|ihop|red lobster|red robin|cheesecake factory|golden corral|buffalo wild wings|shoneys|el patron|moes southwest|walk ons)\b|\b(?:restaurant|pizzeria|steakhouse|barbecue|bbq|grill|taqueria|cafe|diner|bistro|bakery|tavern|eatery|sushi|pancake house|ice cream|smoothie|pizza|tea room|chophouse)\b/,
  },
  {
    names: ["pharmacy", "prescriptions", "medicine", "medical", "medical expenses", "healthcare", "health care", "health"],
    labels: /^(?:pharmacy|pharmacies|drug stores?|medical pharmacies and supplements)$/,
    merchant: /^(?:cvs(?: pharmacy)?|walgreens|rite aid)\b|\b(?:pharmacy|pharmacies|prescriptions|apothecary)\b/,
  },
  {
    names: ["dental", "dentist", "medical", "medical expenses", "healthcare", "health care", "health"],
    labels: /^(?:dental|dentists?|medical dental care)$/,
    merchant: /\b(?:dental|dentistry|orthodontics|orthodontist|oral surgery)\b/,
  },
  {
    names: ["medical", "medical expenses", "healthcare", "health care", "health", "doctor"],
    labels: /^(?:medical(?: (?:primary care|eye care|nursing care|other medical))?|health care|healthcare|doctor|hospitals?)$/,
    merchant: /^(?:labcorp|quest diagnostics|lenscrafters|americas best contacts)\b|\b(?:urgent care|hospital|medical center|medical clinic|family medicine|pediatric(?:s)?|dermatology|optometry|ophthalmology|eye care|chiropractic|physical therapy|behavioral health|health clinic|diagnostic lab)\b/,
  },
  {
    names: ["pets", "pet care", "pet expenses", "vet", "veterinary"],
    labels: /^(?:pet care|pets|veterinary|general services veterinary services|general merchandise pet supplies)$/,
    merchant: /^(?:petco|petsmart|chewy|pet supplies plus|tractor supply pet wash)\b|\b(?:veterinary|animal hospital|pet grooming|pet resort|dog boarding)\b/,
  },
  {
    names: ["car maintenance", "auto maintenance", "auto repair", "car repairs", "vehicle maintenance", "car expenses", "transportation", "transport"],
    labels: /^(?:auto maintenance|auto repair|automotive|vehicle maintenance|general services automotive|transportation automotive)$/,
    merchant: /^(?:autozone|advance auto parts|oreilly auto|napa auto parts|pep boys|jiffy lube|take 5 oil|valvoline|mavis tire|discount tire|firestone complete|ntb tire|quick quack|mister car wash|tommys express|zips car wash)\b|\b(?:auto repair|auto parts|oil change|tire center|tire shop|car wash|automotive service|auto detailing|collision center)\b/,
  },
  {
    names: ["parking and tolls", "parking", "tolls", "transportation", "transport"],
    labels: /^(?:parking|tolls|parking and tolls|transportation parking|transportation tolls)$/,
    merchant: /^(?:parkmobile|spothero|ez pass|sunpass|peach pass|ipass)\b|\b(?:parking garage|parking authority|toll road|express toll)\b/,
  },
  {
    names: ["rideshare", "rides and transit", "public transportation", "transportation", "transport"],
    labels: /^(?:transit|taxi|rideshare|transportation taxis and ride shares|transportation public transit|transportation other transportation)$/,
    merchant: /^(?:uber(?: trip| ride)?|lyft|amtrak|greyhound|bolt ride)\b|\b(?:taxi service|transit authority|metro transit)\b/,
  },
  {
    names: ["travel", "flights", "vacation", "transportation", "transport"],
    labels: /^(?:travel flights|airfare|flights|airlines?)$/,
    merchant: /^(?:delta air|american airlines|united airlines|southwest airlines|spirit airlines|frontier airlines|allegiant(?: air)?|jetblue|alaska airlines|breeze airways)\b|\bairlines\b/,
  },
  {
    names: ["travel", "hotels", "lodging", "vacation"],
    labels: /^(?:lodging|hotels?|travel(?: lodging| other travel)?)$/,
    merchant: /^(?:airbnb|vrbo|expedia|booking com|hotels com|holiday inn|hampton inn|marriott|hilton|hyatt|la quinta|best western|motel 6|comfort inn|wyndham|staybridge suites|fairfield inn)\b|\b(?:hotel|motel|resort|campground)\b/,
  },
  {
    names: ["car rental", "travel", "transportation", "transport"],
    labels: /^(?:car rentals?|travel rental cars)$/,
    merchant: /^(?:enterprise rent a car|hertz(?: car rental)?|avis rent a car|budget car rental|alamo rent a car|turo)\b|\b(?:rent a car|car rental)\b/,
  },
  {
    names: ["insurance", "auto insurance", "home insurance", "insurance premiums"],
    labels: /^(?:insurance|insurance premiums|general services insurance)$/,
    merchant: /^(?:state farm|geico|progressive insurance|allstate|liberty mutual|nationwide insurance|farmers insurance|farm bureau insurance|usaa insurance|travelers insurance|aflac|mutual of omaha|blue cross blue shield)\b|\b(?:insurance premium|life insurance|health insurance|insurance company|insurance agency)\b/,
  },
  {
    names: ["home improvement", "home maintenance", "home repairs", "home and garden", "hardware", "household", "housing"],
    labels: /^(?:home improvement(?: repair and maintenance| other home improvement)?|home maintenance|hardware stores?)$/,
    merchant: /^(?:(?:the )?home depot|lowes|ace hardware|true value|menards|harbor freight|sherwin williams|tractor supply)\b|\b(?:hardware|plumbing|electrician|electrical service|heating and air|hvac|roofing|pest control|lawn care|landscaping|home repair|lumber yard)\b/,
  },
  {
    names: ["electricity", "electric", "power", "utilities", "housing"],
    labels: /^(?:electricity|electric|power|utilities electricity|rent and utilities gas and electricity)$/,
    merchant: /^(?:alabama power|tennessee valley electric|duke energy|pge|georgia power|florida power|huntsville utilities|florence utilities|tv a electric)\b|\b(?:electric cooperative|electric utility|power company|electric membership)\b/,
  },
  {
    names: ["water sewer and trash", "water and sewer", "water", "utilities", "housing"],
    labels: /^(?:water|sewer|trash|sanitation|water and sewer|rent and utilities water|rent and utilities sewage and waste management)$/,
    merchant: /^(?:waste management|republic services|wm waste)\b|\b(?:water department|water works|waterworks|water authority|water utility|sewer district|sanitation services|garbage service|solid waste)\b/,
  },
  {
    names: ["internet", "cable and internet", "internet and phone", "utilities", "housing"],
    labels: /^(?:internet|broadband|cable|rent and utilities internet and cable)$/,
    merchant: /^(?:xfinity|comcast|spectrum|charter communications|centurylink|frontier communications|google fiber|starlink|wow internet|c spire fiber|att internet)\b|\b(?:broadband|fiber internet|cable internet)\b/,
  },
  {
    names: ["phone", "cell phone", "mobile phone", "telephone", "internet and phone", "utilities", "housing"],
    labels: /^(?:phone|mobile phone|telephone|rent and utilities telephone)$/,
    merchant: /^(?:verizon|t mobile|tmobile|att(?: mobility)?|at t|cricket wireless|boost mobile|mint mobile|visible wireless|straight talk|us cellular|c spire)\b|\b(?:cell phone service|wireless bill)\b/,
  },
  {
    names: ["utilities", "housing"],
    labels: /^(?:utilities|rent and utilities other utilities)$/,
    merchant: /\b(?:public utilities|utility district|natural gas utility|gas company|propane delivery)\b/,
  },
  {
    names: ["mortgage", "rent", "housing", "rent and mortgage"],
    labels: /^(?:rent|mortgage|housing|rent and utilities rent|loan payments mortgage payment)$/,
    merchant: /^(?:rocket mortgage|mr cooper mortgage|pennymac)\b|\b(?:mortgage|property management|apartment rent|rental housing|homeowners association|hoa dues)\b/,
  },
  {
    names: ["subscriptions", "streaming", "entertainment", "fun"],
    labels: /^(?:subscriptions|streaming|entertainment tv and movies|entertainment music and audio)$/,
    merchant: /^(?:netflix|hulu|spotify|disney plus|disneyplus|peacock|paramount plus|apple tv|itunes|audible|youtube premium|youtube tv|sling tv|pandora|siriusxm|hbo max|britbox|discovery plus|amzn prime|amazon prime|amazon digital(?: services)?)\b/,
  },
  {
    names: ["entertainment", "events", "recreation", "fun"],
    labels: /^(?:entertainment(?: casinos and gambling| video games| other entertainment)?|tickets|recreation)$/,
    merchant: /^(?:ticketmaster|stubhub|seatgeek|live nation|amc theatres|regal cinemas|cinemark|steam games|playstation network|xbox|nintendo eshop|gamestop|dave and busters|topgolf|bowlero|ticketweb|six flags)\b|\b(?:movie theater|cinema|bowling alley|escape room|theme park|amusement park|ticket office|performing arts)\b/,
  },
  {
    names: ["fitness", "gym", "gym membership", "health and fitness", "recreation", "fun"],
    labels: /^(?:fitness|gym|personal care gyms and fitness centers)$/,
    merchant: /^(?:planet fitness|crunch fitness|anytime fitness|orangetheory|ymca|la fitness|eos fitness|gold s gym|golds gym|peloton)\b|\b(?:fitness center|gym membership|crossfit|pilates studio|yoga studio)\b/,
  },
  {
    names: ["personal care", "haircuts", "beauty", "salon", "household"],
    labels: /^(?:personal care(?: hair and beauty| other personal care)?|haircuts?|beauty salons?)$/,
    merchant: /^(?:great clips|sport clips|supercuts|ulta beauty|sephora|sally beauty|bath and body works)\b|\b(?:barber(?:shop| shop)?|hair salon|nail salon|nail spa|hair studio|beauty salon)\b/,
  },
  {
    names: ["clothing", "clothes", "clothing and shoes", "apparel", "shopping"],
    labels: /^(?:clothing|apparel|shoes|general merchandise clothing and accessories)$/,
    merchant: /^(?:old navy|gap(?: factory)?|banana republic|kohls|jcpenney|j c penney|macys|belk|nordstrom|ross dress for less|tj maxx|marshalls|burlington|dillards|shoe carnival|foot locker|journeys|nike(?: store)?|adidas|american eagle|aerie|shein)\b|\b(?:shoe store|clothing store|uniform shop)\b/,
  },
  {
    names: ["electronics", "technology", "shopping", "general merchandise"],
    labels: /^(?:electronics|general merchandise electronics)$/,
    merchant: /^(?:best buy|micro center|newegg|adorama|b h photo)\b/,
  },
  {
    names: ["software", "software subscriptions", "subscriptions", "technology"],
    labels: /^(?:software|software subscriptions|general services computer services)$/,
    merchant: /^(?:openai|chatgpt|claude ai|anthropic|microsoft 365|adobe(?: creative cloud)?|canva|github|cursor(?: com| so)?|notion|dropbox|grammarly|zoom video|firecrawl(?: dev)?|supabase|railway com|vercel|render com|digitalocean|cloudflare|jetbrains|lovable(?: dev)?|windsurf)\b/,
  },
  {
    names: ["shopping", "general merchandise", "general shopping", "retail", "household supplies", "household"],
    labels: /^(?:shopping|general merchandise(?: superstores| discount stores| online marketplaces| convenience stores| other general merchandise)?|department stores?|retail stores?|household supplies)$/,
    merchant: /^(?:walmart|wal mart|wm supercenter|target|costco|samsclub|sams club|dollar general|dollar tree|family dollar|five below|big lots|amazon|amzn|ebay|etsy|temu|thriftbooks|mercari|hobby lobby|michaels|joann|cricut|dtfgo|circle k|7 eleven|bucees|buc ees)\b/,
  },
  {
    names: ["childcare", "child care", "daycare", "kids", "children"],
    labels: /^(?:childcare|child care|daycare|personal care childcare)$/,
    merchant: /\b(?:daycare|day care|childcare|child care|nursery school|after school care|learning daycare)\b/,
  },
  {
    names: ["education", "school", "school expenses", "tuition", "kids"],
    labels: /^(?:education|tuition|school|general services education)$/,
    merchant: /^(?:schoolcash online|myschoolbucks|powerschool payments|nelnet tuition|coursera|udemy)\b|\b(?:christian (?:s|scho|school)|high school|elementary school|middle school|school tuition|school lunch|university bookstore|college bookstore|tuition payment|school fees)\b/,
  },
  {
    names: ["charity", "donations", "giving", "tithes"],
    labels: /^(?:charity|donations?|giving|tithes|government and non profit donations)$/,
    merchant: /^(?:givelify|tithe ly|pushpay|gofundme|united way|american red cross)\b|\b(?:church giving|church tithe|charitable donation|food bank donation|habitat for humanity donation)\b/,
  },
  {
    names: ["taxes", "tax payments", "income tax"],
    labels: /^(?:taxes|tax payments|government and non profit tax payment)$/,
    merchant: /^(?:irs usataxpymt|irs tax|us treasury tax|eftps|alabama department of revenue)\b|\b(?:property tax|income tax payment|county tax collector)\b/,
  },
  {
    names: ["tax preparation", "professional fees", "professional services", "taxes"],
    labels: /^(?:accounting|tax preparation|legal services|general services accounting and financial planning|general services consulting and legal)$/,
    merchant: /^(?:turbotax|h r block|hr block|jackson hewitt|taxact|freetaxusa|legalzoom)\b|\b(?:tax preparation|accounting services|law offices|legal services)\b/,
  },
  {
    names: ["bank fees", "fees", "bank charges"],
    labels: /^(?:fees|bank fees(?: atm fees| foreign transaction fees| insufficient funds| interest charge| overdraft fees| other bank fees)?|service charges?)$/,
    merchant: /^(?:overdraft fee|monthly service fee|atm fee|foreign transaction fee|non sufficient funds fee|nsf fee|returned item fee|paper statement fee)\b/,
  },
  {
    names: ["paycheck", "paychecks", "salary", "wages", "employment income"],
    labels: /^(?:salary|wages|payroll|paychecks?|income wages)$/,
    merchant: /\b(?:payroll|salary|paycheck|paychex payroll|adp wages|gusto payroll)\b/,
  },
  {
    names: ["interest income", "interest", "investment income", "other income"],
    labels: /^(?:interest|interest income|income interest earned)$/,
    merchant: /\b(?:interest earned|interest credit|interest paid|interest income)\b/,
  },
  {
    names: ["retirement income", "pension", "social security", "benefits", "other income"],
    labels: /^(?:pension|retirement income|government benefits|income retirement pension|income unemployment)$/,
    merchant: /\b(?:ssa treas 310|social security benefit|pension payment|retirement benefit|unemployment benefit)\b/,
  },
  {
    names: ["tax refund", "tax refunds", "other income"],
    labels: /^(?:tax refund|tax refunds|income tax refund)$/,
    merchant: /\b(?:irs treas 310 tax ref|tax refund|state tax refund)\b/,
  },
];
