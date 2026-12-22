export type EmojiCategoryId =
  | 'recent'
  | 'smileys'
  | 'people'
  | 'nature'
  | 'food'
  | 'activities'
  | 'travel'
  | 'objects'
  | 'symbols';

export type SkinToneId =
  | 'default'
  | 'light'
  | 'medium-light'
  | 'medium'
  | 'medium-dark'
  | 'dark';

export interface SkinToneOption {
  id: SkinToneId;
  label: string;
  modifier: string;
  swatch: string;
}

export interface EmojiCategoryMeta {
  id: EmojiCategoryId;
  label: string;
  icon: string;
}

export interface EmojiEntry {
  emoji: string;
  name: string;
  category: Exclude<EmojiCategoryId, 'recent'>;
  keywords: string[];
  skinTone?: boolean;
}

export const SKIN_TONES: readonly SkinToneOption[] = [
  { id: 'default', label: 'Default yellow', modifier: '', swatch: '#ffd54f' },
  { id: 'light', label: 'Light skin tone', modifier: '\u{1F3FB}', swatch: '#f7d7c4' },
  { id: 'medium-light', label: 'Medium-light skin tone', modifier: '\u{1F3FC}', swatch: '#e5b89b' },
  { id: 'medium', label: 'Medium skin tone', modifier: '\u{1F3FD}', swatch: '#c68e65' },
  { id: 'medium-dark', label: 'Medium-dark skin tone', modifier: '\u{1F3FE}', swatch: '#9c6440' },
  { id: 'dark', label: 'Dark skin tone', modifier: '\u{1F3FF}', swatch: '#5c3b28' },
] as const;

export const EMOJI_CATEGORIES: readonly EmojiCategoryMeta[] = [
  { id: 'recent', label: 'Recent', icon: '🕒' },
  { id: 'smileys', label: 'Smileys & Emotion', icon: '😀' },
  { id: 'people', label: 'People & Gestures', icon: '👋' },
  { id: 'nature', label: 'Animals & Nature', icon: '🌿' },
  { id: 'food', label: 'Food & Drink', icon: '🍕' },
  { id: 'activities', label: 'Activities', icon: '🎉' },
  { id: 'travel', label: 'Travel & Places', icon: '✈️' },
  { id: 'objects', label: 'Objects', icon: '💡' },
  { id: 'symbols', label: 'Symbols & Hearts', icon: '❤️' },
] as const;

type RawEmojiTuple = [
  emoji: string,
  name: string,
  keywords: string,
  skinTone?: boolean,
];

function buildCategory(
  category: Exclude<EmojiCategoryId, 'recent'>,
  rows: RawEmojiTuple[],
): EmojiEntry[] {
  return rows.map(([emoji, name, kw, skinTone]) => ({
    emoji,
    name,
    category,
    keywords: kw.split(' ').filter(Boolean),
    ...(skinTone ? { skinTone: true } : {}),
  }));
}

/**
 * Curated Unicode-standard emoji catalog modeled after Gboard / modern social apps,
 * with bilingual English + Swedish keywords, skin-tone flags, and ZWJ sequences.
 * Rendered via Google Noto Color Emoji (COLRv1, SIL OFL 1.1) on Windows and system
 * Noto Color Emoji on Android.
 */
export const EMOJI_CATALOG: readonly EmojiEntry[] = [
  ...buildCategory('smileys', [
    ['😀', 'Grinning Face', 'happy smile glad leende'],
    ['😃', 'Grinning Face with Big Eyes', 'happy smile glad le'],
    ['😄', 'Grinning Face with Smiling Eyes', 'happy laugh skratt glad'],
    ['😁', 'Beaming Face', 'grin teeth leende nöjd'],
    ['😆', 'Grinning Squinting Face', 'laugh haha lol skratt'],
    ['😅', 'Grinning Face with Sweat', 'nervous relief haha svett'],
    ['🤣', 'Rolling on the Floor Laughing', 'rofl lol lmao skrattar'],
    ['😂', 'Face with Tears of Joy', 'laugh cry lol haha skratt gråt'],
    ['🙂', 'Slightly Smiling Face', 'smile ok lagom leende'],
    ['🙃', 'Upside-Down Face', 'silly sarcasm upp och ner'],
    ['🫠', 'Melting Face', 'melt hot awkward smälter'],
    ['😉', 'Winking Face', 'wink flirt blink'],
    ['😊', 'Smiling Face with Smiling Eyes', 'blush warm glad gullig'],
    ['😇', 'Smiling Face with Halo', 'angel innocent ängel snäll'],
    ['🥰', 'Smiling Face with Hearts', 'love adore kär hjärtan'],
    ['😍', 'Heart Eyes', 'love crush kärlek hjärtögon'],
    ['🤩', 'Star-Struck', 'wow excited star stjärna'],
    ['😘', 'Face Blowing a Kiss', 'kiss love puss kyss'],
    ['😗', 'Kissing Face', 'kiss puss'],
    ['☺️', 'Smiling Face', 'blush cozy mys'],
    ['😚', 'Kissing Face with Closed Eyes', 'kiss puss'],
    ['😙', 'Kissing Face with Smiling Eyes', 'kiss puss'],
    ['🥲', 'Smiling Face with Tear', 'proud touched rörd tår'],
    ['😋', 'Face Savoring Food', 'yum delicious gott mums'],
    ['😛', 'Face with Tongue', 'playful silly tunga bus'],
    ['😜', 'Winking Face with Tongue', 'crazy silly wink tokig'],
    ['🤪', 'Zany Face', 'goofy wild galen knäpp'],
    ['😝', 'Squinting Face with Tongue', 'playful haha busig'],
    ['🤑', 'Money-Mouth Face', 'rich cash pengar rik'],
    ['🤗', 'Hugging Face', 'hug warm kram'],
    ['🤭', 'Face with Hand Over Mouth', 'oops giggle fniss oj'],
    ['🫢', 'Face with Open Eyes and Hand Over Mouth', 'gasp omg oj'],
    ['🫣', 'Face with Peeking Eye', 'peek shy smygkika'],
    ['🤫', 'Shushing Face', 'quiet secret shh tyst hemlis'],
    ['🤔', 'Thinking Face', 'hmm wonder funderar tänker'],
    ['🫡', 'Saluting Face', 'salute respect yes sir'],
    ['🤐', 'Zipper-Mouth Face', 'secret quiet tyst'],
    ['🤨', 'Face with Raised Eyebrow', 'skeptical sus skeptisk'],
    ['😐', 'Neutral Face', 'meh blank neutral'],
    ['😑', 'Expressionless Face', 'annoyed blank stel'],
    ['😶', 'Face Without Mouth', 'speechless silent mållös'],
    ['🫥', 'Dotted Line Face', 'invisible hide osynlig'],
    ['😶‍🌫️', 'Face in Clouds', 'foggy dream zwj moln dimma'],
    ['😏', 'Smirking Face', 'smug flirt lurig'],
    ['😒', 'Unamused Face', 'bored meh trött'],
    ['🙄', 'Face with Rolling Eyes', 'eyeroll whatever himla'],
    ['😬', 'Grimacing Face', 'awkward yikes pinsam'],
    ['😮‍💨', 'Face Exhaling', 'sigh relief zwj suck andas'],
    ['🤥', 'Lying Face', 'pinocchio lie lögn'],
    ['😌', 'Relieved Face', 'calm peace lugn lättnad'],
    ['😔', 'Pensive Face', 'sad sorry ledsen depp'],
    ['😪', 'Sleepy Face', 'tired sleep trött sömnig'],
    ['🤤', 'Drooling Face', 'drool yum dreglar'],
    ['😴', 'Sleeping Face', 'zzz sleep nap sover godnatt'],
    ['😷', 'Face with Medical Mask', 'sick mask sjuk'],
    ['🤒', 'Face with Thermometer', 'fever sick feber sjuk'],
    ['🤕', 'Face with Head-Bandage', 'hurt ouch skadad aj'],
    ['🤢', 'Nauseated Face', 'gross sick illamående äckligt'],
    ['🤮', 'Face Vomiting', 'puke sick spy'],
    ['🤧', 'Sneezing Face', 'achoo cold förkyld nys'],
    ['🥵', 'Hot Face', 'heat sweat varm het'],
    ['🥶', 'Cold Face', 'freezing ice kall fryser'],
    ['🥴', 'Woozy Face', 'dizzy tipsy yr'],
    ['😵', 'Face with Crossed-Out Eyes', 'dizzy dead yr'],
    ['😵‍💫', 'Face with Spiral Eyes', 'hypnotized confused zwj snurrig'],
    ['🤯', 'Exploding Head', 'mind blown wow chock'],
    ['🤠', 'Cowboy Hat Face', 'yeehaw western cowboy'],
    ['🥳', 'Partying Face', 'party birthday fest grattis'],
    ['🥸', 'Disguised Face', 'incognito glasses förklädd'],
    ['😎', 'Smiling Face with Sunglasses', 'cool chill solglasögon snygg'],
    ['🤓', 'Nerd Face', 'smart glasses nörd smart'],
    ['🧐', 'Face with Monocle', 'inspect fancy granska'],
    ['😕', 'Confused Face', 'unsure förvirrad'],
    ['🫤', 'Face with Diagonal Mouth', 'meh unsure tveksam'],
    ['😟', 'Worried Face', 'anxious orolig'],
    ['🙁', 'Slightly Frowning Face', 'sad ledsen'],
    ['😮', 'Face with Open Mouth', 'surprised oj förvånad'],
    ['😯', 'Hushed Face', 'surprised wow'],
    ['😲', 'Astonished Face', 'shocked omg chockad'],
    ['😳', 'Flushed Face', 'embarrassed shy generad'],
    ['🥺', 'Pleading Face', 'puppy eyes please snälla gullig'],
    ['🥹', 'Face Holding Back Tears', 'emotional cute rörd tår'],
    ['😦', 'Frowning Face with Open Mouth', 'shocked'],
    ['😧', 'Anguished Face', 'pain worried'],
    ['😨', 'Fearful Face', 'scared rädd'],
    ['😰', 'Anxious Face with Sweat', 'nervous stress nervös'],
    ['😥', 'Sad but Relieved Face', 'phew ledsen'],
    ['😢', 'Crying Face', 'tear sad gråter ledsen'],
    ['😭', 'Loudly Crying Face', 'sob tears gråter mycket'],
    ['😱', 'Face Screaming in Fear', 'scream omg skrik rädd'],
    ['😖', 'Confounded Face', 'frustrated'],
    ['😣', 'Persevering Face', 'struggle'],
    ['😞', 'Disappointed Face', 'sad besviken'],
    ['😓', 'Downcast Face with Sweat', 'tired stressed'],
    ['😩', 'Weary Face', 'exhausted ork'],
    ['😫', 'Tired Face', 'exhausted trött'],
    ['🥱', 'Yawning Face', 'bored sleepy gäspar trött'],
    ['😤', 'Face with Steam From Nose', 'angry proud arg'],
    ['😡', 'Enraged Face', 'mad angry arg förbannad'],
    ['😠', 'Angry Face', 'mad angry arg sur'],
    ['🤬', 'Face with Symbols on Mouth', 'swear furious svär'],
    ['😈', 'Smiling Face with Horns', 'devil naughty djävul busig'],
    ['👿', 'Angry Face with Horns', 'devil angry'],
    ['💀', 'Skull', 'dead lol dödskalle skratt'],
    ['☠️', 'Skull and Crossbones', 'danger pirate fara'],
    ['💩', 'Pile of Poo', 'poop funny bajs'],
    ['🤡', 'Clown Face', 'clown silly'],
    ['👻', 'Ghost', 'spooky boo spöke halloween'],
    ['👽', 'Alien', 'ufo space utomjording'],
    ['🤖', 'Robot', 'bot ai tech robot'],
    ['😺', 'Grinning Cat', 'cat happy katt'],
    ['😻', 'Smiling Cat with Heart-Eyes', 'cat love katt kär'],
    ['😼', 'Cat with Wry Smile', 'cat smirk katt'],
    ['😿', 'Crying Cat', 'cat sad katt ledsen'],
    ['🙈', 'See-No-Evil Monkey', 'monkey shy apa pinsam'],
    ['🙉', 'Hear-No-Evil Monkey', 'monkey apa'],
    ['🙊', 'Speak-No-Evil Monkey', 'monkey oops apa oj'],
    ['🙂‍↔️', 'Head Shaking Horizontally', 'no nope zwj nej'],
    ['🙂‍↕️', 'Head Shaking Vertically', 'yes nod zwj ja'],
  ]),

  ...buildCategory('people', [
    ['👋', 'Waving Hand', 'hello hi bye hej hejdå vinka', true],
    ['🤚', 'Raised Back of Hand', 'hand stop', true],
    ['🖐️', 'Hand with Fingers Splayed', 'five high five hand', true],
    ['✋', 'Raised Hand', 'stop high five hand', true],
    ['👌', 'OK Hand', 'ok nice perfect bra', true],
    ['🤌', 'Pinched Fingers', 'italian chef kiss', true],
    ['🤏', 'Pinching Hand', 'tiny small lite', true],
    ['✌️', 'Victory Hand', 'peace v fred seger', true],
    ['🤞', 'Crossed Fingers', 'luck hope tur hoppas', true],
    ['🫰', 'Hand with Index Finger and Thumb Crossed', 'love money snap hjärta', true],
    ['🤟', 'Love-You Gesture', 'love rock ily', true],
    ['🤘', 'Sign of the Horns', 'rock metal cool', true],
    ['🤙', 'Call Me Hand', 'shaka chill ring', true],
    ['👈', 'Backhand Index Pointing Left', 'left vänster peka', true],
    ['👉', 'Backhand Index Pointing Right', 'right höger peka', true],
    ['👆', 'Backhand Index Pointing Up', 'up upp peka', true],
    ['👇', 'Backhand Index Pointing Down', 'down ner peka', true],
    ['☝️', 'Index Pointing Up', 'one wait ett', true],
    ['👍', 'Thumbs Up', 'like yes good bra tummen upp', true],
    ['👎', 'Thumbs Down', 'dislike no bad dåligt tummen ner', true],
    ['✊', 'Raised Fist', 'power solidarity knytnäve', true],
    ['👊', 'Oncoming Fist', 'fist bump bro', true],
    ['🤛', 'Left-Facing Fist', 'fist bump', true],
    ['🤜', 'Right-Facing Fist', 'fist bump', true],
    ['👏', 'Clapping Hands', 'applause bravo klapp grattis', true],
    ['🙌', 'Raising Hands', 'yay celebrate hurra fira', true],
    ['🫶', 'Heart Hands', 'love heart kram kärlek hjärta', true],
    ['👐', 'Open Hands', 'hug open', true],
    ['🤲', 'Palms Up Together', 'please pray', true],
    ['🤝', 'Handshake', 'deal agree friend kompis avtal', true],
    ['🙏', 'Folded Hands', 'please thank you tack snälla bön', true],
    ['✍️', 'Writing Hand', 'write note skriva', true],
    ['💅', 'Nail Polish', 'sassy nails naglar snygg', true],
    ['💪', 'Flexed Biceps', 'strong gym workout stark träna', true],
    ['👀', 'Eyes', 'look see watch ögon kolla'],
    ['👁️', 'Eye', 'look öga'],
    ['🧠', 'Brain', 'smart think hjärna'],
    ['💋', 'Kiss Mark', 'lips kiss puss kyss'],
    ['👶', 'Baby', 'child kid bebis', true],
    ['👦', 'Boy', 'kid pojke', true],
    ['👧', 'Girl', 'kid flicka', true],
    ['🧑', 'Person', 'human person', true],
    ['👩', 'Woman', 'female kvinna', true],
    ['👨', 'Man', 'male man', true],
    ['🙋‍♀️', 'Woman Raising Hand', 'hi question zwj hand', true],
    ['🙋‍♂️', 'Man Raising Hand', 'hi question zwj hand', true],
    ['🤦‍♀️', 'Woman Facepalming', 'omg duh zwj facepalm', true],
    ['🤦‍♂️', 'Man Facepalming', 'omg duh zwj facepalm', true],
    ['🤷‍♀️', 'Woman Shrugging', 'idk shrug zwj vet inte', true],
    ['🤷‍♂️', 'Man Shrugging', 'idk shrug zwj vet inte', true],
    ['👩‍💻', 'Woman Technologist', 'dev code computer zwj dator jobb', true],
    ['👨‍💻', 'Man Technologist', 'dev code computer zwj dator jobb', true],
    ['🧑‍🎨', 'Artist', 'art paint draw zwj konst rita', true],
    ['🧑‍🍳', 'Cook', 'chef food zwj kock mat', true],
    ['👩‍🚀', 'Woman Astronaut', 'space rocket zwj rymd', true],
    ['💃', 'Woman Dancing', 'dance party dans fest', true],
    ['🕺', 'Man Dancing', 'dance party dans fest', true],
    ['🏃', 'Person Running', 'run sport springa löpning', true],
    ['🧘', 'Person in Lotus Position', 'yoga calm meditation lugn', true],
    ['🧑‍🤝‍🧑', 'People Holding Hands', 'friends couple zwj vänner par', true],
    ['🫂', 'People Hugging', 'hug comfort kram'],
    ['💑', 'Couple with Heart', 'love romance par kärlek'],
    ['👩‍❤️‍👨', 'Couple with Heart Woman Man', 'love romance zwj par kärlek'],
    ['👨‍👩‍👧‍👦', 'Family', 'home parents kids zwj familj'],
    ['👣', 'Footprints', 'steps walk fotspår'],
  ]),

  ...buildCategory('nature', [
    ['🐶', 'Dog Face', 'puppy pet hund valp'],
    ['🐱', 'Cat Face', 'kitty pet katt'],
    ['🐭', 'Mouse Face', 'mouse mus'],
    ['🐹', 'Hamster', 'pet cute hamster'],
    ['🐰', 'Rabbit Face', 'bunny kanin'],
    ['🦊', 'Fox', 'fox räv'],
    ['🐻', 'Bear', 'bear björn'],
    ['🐻‍❄️', 'Polar Bear', 'arctic snow zwj isbjörn'],
    ['🐼', 'Panda', 'panda cute'],
    ['🐨', 'Koala', 'koala cute'],
    ['🐯', 'Tiger Face', 'tiger'],
    ['🦁', 'Lion', 'lion lejon'],
    ['🐮', 'Cow Face', 'cow ko'],
    ['🐷', 'Pig Face', 'pig gris'],
    ['🐸', 'Frog', 'frog groda'],
    ['🐵', 'Monkey Face', 'monkey apa'],
    ['🐔', 'Chicken', 'bird kyckling höna'],
    ['🐧', 'Penguin', 'cold bird pingvin'],
    ['🐦', 'Bird', 'bird fågel'],
    ['🐥', 'Front-Facing Baby Chick', 'easter chick kyckling'],
    ['🦆', 'Duck', 'duck anka'],
    ['🦅', 'Eagle', 'eagle örn'],
    ['🦉', 'Owl', 'owl night uggla'],
    ['🦇', 'Bat', 'spooky fladdermus'],
    ['🐺', 'Wolf', 'wolf varg'],
    ['🐝', 'Honeybee', 'bee honey bi honung'],
    ['🦋', 'Butterfly', 'butterfly fjäril'],
    ['🐌', 'Snail', 'slow snigel'],
    ['🐞', 'Lady Beetle', 'bug luck nyckelpiga'],
    ['🐢', 'Turtle', 'slow sköldpadda'],
    ['🐍', 'Snake', 'snake orm'],
    ['🦖', 'T-Rex', 'dinosaur dino'],
    ['🐙', 'Octopus', 'sea bläckfisk'],
    ['🐬', 'Dolphin', 'ocean delfin'],
    ['🐳', 'Spouting Whale', 'ocean val'],
    ['🦈', 'Shark', 'ocean haj'],
    ['🐕‍🦺', 'Service Dog', 'dog helper zwj hund'],
    ['🐈‍⬛', 'Black Cat', 'cat luck halloween zwj svart katt'],
    ['🐦‍🔥', 'Phoenix', 'fire bird rise zwj fenix'],
    ['🐾', 'Paw Prints', 'pet dog cat tassar'],
    ['💐', 'Bouquet', 'flowers gift bukett blommor'],
    ['🌸', 'Cherry Blossom', 'pink spring flower körsbärsblomma vår'],
    ['🌹', 'Rose', 'flower love ros kärlek'],
    ['🌺', 'Hibiscus', 'flower tropical blomma'],
    ['🌻', 'Sunflower', 'summer flower solros sommar'],
    ['🌼', 'Blossom', 'flower blomma'],
    ['🌷', 'Tulip', 'spring flower tulpan vår'],
    ['🌱', 'Seedling', 'plant grow skott växt'],
    ['🪴', 'Potted Plant', 'houseplant krukväxt'],
    ['🌲', 'Evergreen Tree', 'pine forest gran skog'],
    ['🌳', 'Deciduous Tree', 'tree nature träd'],
    ['🌴', 'Palm Tree', 'beach summer palm semester'],
    ['🌵', 'Cactus', 'desert kaktus'],
    ['🍀', 'Four Leaf Clover', 'luck fyrklöver tur'],
    ['🍁', 'Maple Leaf', 'autumn fall höst löv'],
    ['🍂', 'Fallen Leaf', 'autumn höst'],
    ['🌿', 'Herb', 'leaf green blad natur'],
    ['🍄', 'Mushroom', 'forest svamp'],
    ['☀️', 'Sun', 'sunny warm summer sol sommar'],
    ['🌤️', 'Sun Behind Small Cloud', 'weather väder sol'],
    ['⛅', 'Sun Behind Cloud', 'weather moln'],
    ['☁️', 'Cloud', 'weather moln'],
    ['🌧️', 'Cloud with Rain', 'rain regn'],
    ['⛈️', 'Cloud with Lightning and Rain', 'storm åska'],
    ['❄️', 'Snowflake', 'winter cold snow snö vinter'],
    ['☃️', 'Snowman', 'winter snögubbe'],
    ['🌈', 'Rainbow', 'colors pride regnbåge'],
    ['⚡', 'High Voltage', 'lightning fast blixt energi'],
    ['🔥', 'Fire', 'lit hot flame eld het grym'],
    ['💧', 'Droplet', 'water drop vatten droppe'],
    ['🌊', 'Water Wave', 'ocean sea surf våg hav'],
    ['🌙', 'Crescent Moon', 'night sleep måne natt'],
    ['🌕', 'Full Moon', 'night fullmåne'],
    ['⭐', 'Star', 'favorite stjärna'],
    ['🌟', 'Glowing Star', 'sparkle star lysande stjärna'],
    ['✨', 'Sparkles', 'magic shine glitter gnistra'],
    ['💫', 'Dizzy', 'star shooting stjärnfall'],
    ['🌍', 'Globe Europe-Africa', 'earth world jorden världen'],
  ]),

  ...buildCategory('food', [
    ['🍏', 'Green Apple', 'fruit äpple'],
    ['🍎', 'Red Apple', 'fruit äpple'],
    ['🍐', 'Pear', 'fruit päron'],
    ['🍊', 'Tangerine', 'orange apelsin'],
    ['🍋', 'Lemon', 'sour citron'],
    ['🍋‍🟩', 'Lime', 'citrus green zwj lime'],
    ['🍌', 'Banana', 'fruit banan'],
    ['🍉', 'Watermelon', 'summer vattenmelon'],
    ['🍇', 'Grapes', 'fruit vindruvor'],
    ['🍓', 'Strawberry', 'berry summer jordgubbe'],
    ['🫐', 'Blueberries', 'berry blåbär'],
    ['🍒', 'Cherries', 'fruit körsbär'],
    ['🍑', 'Peach', 'fruit persika'],
    ['🥭', 'Mango', 'tropical mango'],
    ['🍍', 'Pineapple', 'tropical ananas'],
    ['🥥', 'Coconut', 'tropical kokos'],
    ['🥑', 'Avocado', 'healthy avokado'],
    ['🍅', 'Tomato', 'veg tomat'],
    ['🥕', 'Carrot', 'veg morot'],
    ['🌽', 'Ear of Corn', 'corn majs'],
    ['🌶️', 'Hot Pepper', 'spicy chili stark'],
    ['🥐', 'Croissant', 'breakfast bakery frukost'],
    ['🥖', 'Baguette Bread', 'bread bröd'],
    ['🥨', 'Pretzel', 'snack kringla'],
    ['🥞', 'Pancakes', 'breakfast pannkakor'],
    ['🧇', 'Waffle', 'breakfast våffla'],
    ['🧀', 'Cheese Wedge', 'cheese ost'],
    ['🍳', 'Cooking', 'egg breakfast ägg'],
    ['🥓', 'Bacon', 'breakfast bacon'],
    ['🍔', 'Hamburger', 'burger fastfood hamburgare'],
    ['🍟', 'French Fries', 'fries pommes'],
    ['🍕', 'Pizza', 'food dinner pizza'],
    ['🌭', 'Hot Dog', 'korv'],
    ['🥪', 'Sandwich', 'lunch macka'],
    ['🌮', 'Taco', 'taco fredagsmys'],
    ['🌯', 'Burrito', 'wrap burrito'],
    ['🥗', 'Green Salad', 'healthy sallad'],
    ['🍝', 'Spaghetti', 'pasta'],
    ['🍜', 'Steaming Bowl', 'ramen noodles nudlar'],
    ['🍣', 'Sushi', 'japanese sushi'],
    ['🥟', 'Dumpling', 'dumpling'],
    ['🍦', 'Soft Ice Cream', 'dessert glass'],
    ['🍨', 'Ice Cream', 'dessert glass'],
    ['🍩', 'Doughnut', 'sweet fika munk'],
    ['🍪', 'Cookie', 'sweet fika kaka'],
    ['🎂', 'Birthday Cake', 'party tårta födelsedag'],
    ['🍰', 'Shortcake', 'cake fika tårta'],
    ['🧁', 'Cupcake', 'sweet muffin fika'],
    ['🍫', 'Chocolate Bar', 'candy choklad'],
    ['🍬', 'Candy', 'sweet godis'],
    ['🍿', 'Popcorn', 'movie film popcorn'],
    ['☕', 'Hot Beverage', 'coffee tea fika kaffe te morgon'],
    ['🧋', 'Bubble Tea', 'boba tea'],
    ['🍵', 'Teacup Without Handle', 'matcha tea te'],
    ['🧃', 'Beverage Box', 'juice'],
    ['🥤', 'Cup with Straw', 'soda drink läsk'],
    ['🍺', 'Beer Mug', 'drink pub öl'],
    ['🍻', 'Clinking Beer Mugs', 'cheers skål öl'],
    ['🥂', 'Clinking Glasses', 'champagne cheers skål fira'],
    ['🍷', 'Wine Glass', 'wine vin'],
    ['🍸', 'Cocktail Glass', 'drink cocktail'],
    ['🍹', 'Tropical Drink', 'vacation drink'],
  ]),

  ...buildCategory('activities', [
    ['🎉', 'Party Popper', 'celebrate birthday grattis fest'],
    ['🎊', 'Confetti Ball', 'party konfetti'],
    ['🎈', 'Balloon', 'party birthday ballong'],
    ['🎁', 'Wrapped Gift', 'present birthday paket present'],
    ['🎀', 'Ribbon', 'cute bow rosett'],
    ['🎄', 'Christmas Tree', 'christmas julgran jul'],
    ['🎃', 'Jack-O-Lantern', 'halloween pumpa'],
    ['🎆', 'Fireworks', 'new year fyrverkeri'],
    ['🎇', 'Sparkler', 'celebrate tomtebloss'],
    ['🏆', 'Trophy', 'win champion pokal vinst'],
    ['🥇', '1st Place Medal', 'gold winner guld'],
    ['⚽', 'Soccer Ball', 'football sport fotboll'],
    ['🏀', 'Basketball', 'sport basket'],
    ['🏈', 'American Football', 'sport'],
    ['🎾', 'Tennis', 'sport tennis'],
    ['🏐', 'Volleyball', 'sport'],
    ['🎳', 'Bowling', 'game bowling'],
    ['⛳', 'Flag in Hole', 'golf'],
    ['🏒', 'Ice Hockey', 'sport hockey'],
    ['🎿', 'Skis', 'winter snow skidor'],
    ['🏂', 'Snowboarder', 'winter snowboard'],
    ['🏋️', 'Person Lifting Weights', 'gym workout träna', true],
    ['🚴', 'Person Biking', 'bike cykel', true],
    ['🏊', 'Person Swimming', 'swim simma', true],
    ['🎮', 'Video Game', 'gaming controller spel'],
    ['🕹️', 'Joystick', 'retro game'],
    ['🎲', 'Game Die', 'boardgame tärning'],
    ['🧩', 'Puzzle Piece', 'puzzle pussel'],
    ['♟️', 'Chess Pawn', 'chess schack'],
    ['🎨', 'Artist Palette', 'art paint draw måla rita konst'],
    ['🎭', 'Performing Arts', 'theater drama teater'],
    ['🎬', 'Clapper Board', 'movie film'],
    ['🎤', 'Microphone', 'sing karaoke sång'],
    ['🎧', 'Headphone', 'music listen hörlurar musik'],
    ['🎵', 'Musical Note', 'music song musik'],
    ['🎶', 'Musical Notes', 'music song musik'],
    ['🎸', 'Guitar', 'rock music gitarr'],
    ['🎹', 'Musical Keyboard', 'piano music'],
    ['🥁', 'Drum', 'music trumma'],
    ['🎯', 'Bullseye', 'target goal mål träff'],
    ['🪁', 'Kite', 'wind drake'],
  ]),

  ...buildCategory('travel', [
    ['🚗', 'Automobile', 'car drive bil'],
    ['🚕', 'Taxi', 'cab taxi'],
    ['🚌', 'Bus', 'transit buss'],
    ['🚓', 'Police Car', 'police polis'],
    ['🚑', 'Ambulance', 'emergency ambulans'],
    ['🚒', 'Fire Engine', 'fire brandbil'],
    ['🚲', 'Bicycle', 'bike cykel'],
    ['🛴', 'Kick Scooter', 'scooter sparkcykel'],
    ['🏍️', 'Motorcycle', 'moto motorcykel'],
    ['🚂', 'Locomotive', 'train tåg'],
    ['🚆', 'Train', 'rail tåg'],
    ['✈️', 'Airplane', 'flight travel flyg resa'],
    ['🚀', 'Rocket', 'launch space fast raket'],
    ['🛸', 'Flying Saucer', 'ufo space'],
    ['⛵', 'Sailboat', 'sea segelbåt'],
    ['🚢', 'Ship', 'cruise båt fartyg'],
    ['⚓', 'Anchor', 'sea ankare'],
    ['🗺️', 'World Map', 'travel karta'],
    ['🧭', 'Compass', 'direction kompass'],
    ['🏔️', 'Snow-Capped Mountain', 'alps berg'],
    ['⛰️', 'Mountain', 'hike berg'],
    ['🏕️', 'Camping', 'tent nature tälta'],
    ['🏖️', 'Beach with Umbrella', 'vacation strand semester'],
    ['🏝️', 'Desert Island', 'tropical ö'],
    ['🌅', 'Sunrise', 'morning soluppgång'],
    ['🌇', 'Sunset', 'evening solnedgång'],
    ['🌃', 'Night with Stars', 'city night natt stad'],
    ['🏠', 'House', 'home hus hem'],
    ['🏡', 'House with Garden', 'home hus hemma'],
    ['🏢', 'Office Building', 'work kontor'],
    ['🏥', 'Hospital', 'health sjukhus'],
    ['🏫', 'School', 'study skola'],
    ['🏰', 'Castle', 'fantasy slott'],
    ['🗽', 'Statue of Liberty', 'new york'],
    ['🗼', 'Tokyo Tower', 'japan'],
    ['🎡', 'Ferris Wheel', 'amusement pariserhjul'],
    ['🎢', 'Roller Coaster', 'fun bergochdalbana'],
    ['🇸🇪', 'Flag Sweden', 'sweden sverige flagga'],
    ['🇳🇴', 'Flag Norway', 'norway norge flagga'],
    ['🇩🇰', 'Flag Denmark', 'denmark danmark flagga'],
    ['🇫🇮', 'Flag Finland', 'finland flagga'],
    ['🇺🇸', 'Flag United States', 'usa america flagga'],
    ['🇬🇧', 'Flag United Kingdom', 'uk england flagga'],
    ['🇯🇵', 'Flag Japan', 'japan flagga'],
    ['🏳️‍🌈', 'Rainbow Flag', 'pride lgbtq zwj regnbågsflagga'],
  ]),

  ...buildCategory('objects', [
    ['📱', 'Mobile Phone', 'phone smartphone mobil telefon'],
    ['💻', 'Laptop', 'computer pc work dator'],
    ['🖥️', 'Desktop Computer', 'monitor pc skärm'],
    ['⌨️', 'Keyboard', 'type tangentbord'],
    ['📷', 'Camera', 'photo picture kamera foto'],
    ['📸', 'Camera with Flash', 'photo selfie kamera'],
    ['🎥', 'Movie Camera', 'video film'],
    ['📺', 'Television', 'tv'],
    ['🔋', 'Battery', 'power batteri'],
    ['🔌', 'Electric Plug', 'power charge'],
    ['💡', 'Light Bulb', 'idea bright idé glödlampa'],
    ['🔦', 'Flashlight', 'light ficklampa'],
    ['🕯️', 'Candle', 'cozy mys ljus'],
    ['📚', 'Books', 'read study böcker plugga'],
    ['📖', 'Open Book', 'read bok'],
    ['📝', 'Memo', 'note write anteckning'],
    ['✏️', 'Pencil', 'draw write penna'],
    ['🖊️', 'Pen', 'write penna'],
    ['🖍️', 'Crayon', 'draw krita'],
    ['📌', 'Pushpin', 'pin note nål fäst'],
    ['📍', 'Round Pushpin', 'location pin plats'],
    ['📎', 'Paperclip', 'attach gem'],
    ['✂️', 'Scissors', 'cut sax'],
    ['📅', 'Calendar', 'date schedule kalender'],
    ['⏰', 'Alarm Clock', 'wake time väckarklocka tid'],
    ['⏱️', 'Stopwatch', 'timer'],
    ['⏳', 'Hourglass', 'wait time timglas'],
    ['✉️', 'Envelope', 'mail letter brev'],
    ['💌', 'Love Letter', 'romance note kärleksbrev'],
    ['📦', 'Package', 'delivery box paket'],
    ['🔑', 'Key', 'unlock nyckel'],
    ['🔒', 'Locked', 'security private låst säker'],
    ['🔓', 'Unlocked', 'open olåst'],
    ['🛡️', 'Shield', 'protect security sköld'],
    ['💎', 'Gem Stone', 'diamond luxury diamant'],
    ['👑', 'Crown', 'king queen royal krona'],
    ['👓', 'Glasses', 'glasses glasögon'],
    ['🕶️', 'Sunglasses', 'cool solglasögon'],
    ['🎒', 'Backpack', 'school travel ryggsäck'],
    ['👟', 'Running Shoe', 'sneaker sko'],
    ['🧸', 'Teddy Bear', 'cute plush nalle'],
    ['🪞', 'Mirror', 'reflection spegel'],
    ['🛏️', 'Bed', 'sleep säng'],
    ['🛋️', 'Couch and Lamp', 'sofa chill soffa'],
    ['🧹', 'Broom', 'clean kvast'],
    ['💊', 'Pill', 'medicine medicin'],
    ['🩹', 'Adhesive Bandage', 'heal plåster'],
    ['💰', 'Money Bag', 'cash rich pengar'],
    ['💳', 'Credit Card', 'pay kort'],
    ['🔔', 'Bell', 'notification alert klocka notis'],
    ['📢', 'Loudspeaker', 'announce megafon'],
    ['🔍', 'Magnifying Glass', 'search find sök'],
  ]),

  ...buildCategory('symbols', [
    ['❤️', 'Red Heart', 'love like hjärta kärlek'],
    ['🩷', 'Pink Heart', 'love cute rosa hjärta'],
    ['🧡', 'Orange Heart', 'love warm orange hjärta'],
    ['💛', 'Yellow Heart', 'friendship gult hjärta'],
    ['💚', 'Green Heart', 'nature grönt hjärta'],
    ['🩵', 'Light Blue Heart', 'calm ljusblått hjärta'],
    ['💙', 'Blue Heart', 'trust blått hjärta'],
    ['💜', 'Purple Heart', 'love lila hjärta'],
    ['🖤', 'Black Heart', 'dark svart hjärta'],
    ['🩶', 'Grey Heart', 'silver grått hjärta'],
    ['🤍', 'White Heart', 'pure vitt hjärta'],
    ['🤎', 'Brown Heart', 'warm brunt hjärta'],
    ['💔', 'Broken Heart', 'sad brustet hjärta'],
    ['❤️‍🔥', 'Heart on Fire', 'passion love zwj brinnande hjärta'],
    ['❤️‍🩹', 'Mending Heart', 'healing love zwj läkande hjärta'],
    ['❣️', 'Heart Exclamation', 'love hjärta'],
    ['💕', 'Two Hearts', 'love två hjärtan'],
    ['💞', 'Revolving Hearts', 'love hjärtan'],
    ['💓', 'Beating Heart', 'love hjärta'],
    ['💗', 'Growing Heart', 'love hjärta'],
    ['💖', 'Sparkling Heart', 'love glitter hjärta'],
    ['💘', 'Heart with Arrow', 'cupid love amor'],
    ['💝', 'Heart with Ribbon', 'gift love hjärta'],
    ['💯', 'Hundred Points', '100 perfect hundra'],
    ['💢', 'Anger Symbol', 'mad'],
    ['💥', 'Collision', 'boom bang pang'],
    ['💦', 'Sweat Droplets', 'water sweat'],
    ['💨', 'Dashing Away', 'fast wind snabb'],
    ['💬', 'Speech Balloon', 'chat talk pratbubbla'],
    ['💭', 'Thought Balloon', 'think tankebubbla'],
    ['💤', 'ZZZ', 'sleep tired sova'],
    ['✅', 'Check Mark Button', 'done yes klar bock'],
    ['❌', 'Cross Mark', 'no cancel fel kryss'],
    ['❓', 'Red Question Mark', 'question fråga'],
    ['❗', 'Red Exclamation Mark', 'important utrop'],
    ['‼️', 'Double Exclamation Mark', 'urgent'],
    ['⚠️', 'Warning', 'alert varning'],
    ['🚫', 'Prohibited', 'no stop förbud'],
    ['♻️', 'Recycling Symbol', 'eco återvinning'],
    ['♾️', 'Infinity', 'forever oändlighet'],
    ['🎵', 'Musical Note', 'sound musik'],
    ['➕', 'Plus', 'add plus'],
    ['➖', 'Minus', 'remove minus'],
    ['➡️', 'Right Arrow', 'next pil höger'],
    ['⬅️', 'Left Arrow', 'back pil vänster'],
    ['⬆️', 'Up Arrow', 'up pil upp'],
    ['⬇️', 'Down Arrow', 'down pil ner'],
    ['🔄', 'Counterclockwise Arrows', 'refresh sync uppdatera'],
    ['🆕', 'NEW Button', 'new ny'],
    ['🆗', 'OK Button', 'ok'],
    ['🆘', 'SOS Button', 'help hjälp'],
    ['🔴', 'Red Circle', 'red dot röd'],
    ['🟠', 'Orange Circle', 'orange'],
    ['🟡', 'Yellow Circle', 'yellow gul'],
    ['🟢', 'Green Circle', 'green online grön'],
    ['🔵', 'Blue Circle', 'blue blå'],
    ['🟣', 'Purple Circle', 'purple lila'],
    ['⚫', 'Black Circle', 'black svart'],
    ['⚪', 'White Circle', 'white vit'],
  ]),
];

const RECENT_STORAGE_KEY = 'pane.recentEmojis.v1';
const SKIN_TONE_STORAGE_KEY = 'pane.emojiSkinTone.v1';
const MAX_RECENT_EMOJIS = 24;

/**
 * Applies a Unicode Fitzpatrick skin tone modifier to a skin-tone-capable emoji,
 * properly handling Variation Selector-16 (`\uFE0F`) stripping and ZWJ sequences
 * (e.g. `🤷‍♀️` -> `🤷🏽‍♀️`, `✌️` -> `✌🏽`).
 */
export function applySkinTone(
  entry: Pick<EmojiEntry, 'emoji' | 'skinTone'>,
  toneId: SkinToneId,
): string {
  if (!entry.skinTone || toneId === 'default') return entry.emoji;
  const tone = SKIN_TONES.find((t) => t.id === toneId);
  if (!tone || !tone.modifier) return entry.emoji;

  const zwjIdx = entry.emoji.indexOf('\u200D');
  if (zwjIdx > 0) {
    const firstPart = entry.emoji.slice(0, zwjIdx).replace(/\uFE0F/g, '');
    const rest = entry.emoji.slice(zwjIdx);
    return `${firstPart}${tone.modifier}${rest}`;
  }
  return `${entry.emoji.replace(/\uFE0F/g, '')}${tone.modifier}`;
}

export function searchEmojis(query: string): EmojiEntry[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...EMOJI_CATALOG];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return EMOJI_CATALOG.filter((item) => {
    const haystack = `${item.name.toLowerCase()} ${item.keywords.join(' ').toLowerCase()} ${item.emoji}`;
    return tokens.every((tok) => haystack.includes(tok));
  });
}

export function getEmojisByCategory(
  category: Exclude<EmojiCategoryId, 'recent'>,
): EmojiEntry[] {
  return EMOJI_CATALOG.filter((e) => e.category === category);
}

export function loadRecentEmojis(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .slice(0, MAX_RECENT_EMOJIS);
  } catch {
    return [];
  }
}

export function recordRecentEmoji(emoji: string): string[] {
  const cleaned = emoji.trim();
  if (!cleaned) return loadRecentEmojis();
  const prev = loadRecentEmojis().filter((e) => e !== cleaned);
  const next = [cleaned, ...prev].slice(0, MAX_RECENT_EMOJIS);
  try {
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}

export function loadPreferredSkinTone(): SkinToneId {
  try {
    const raw = localStorage.getItem(SKIN_TONE_STORAGE_KEY);
    if (raw && SKIN_TONES.some((t) => t.id === raw)) {
      return raw as SkinToneId;
    }
  } catch {
    // Ignore
  }
  return 'default';
}

export function savePreferredSkinTone(tone: SkinToneId): void {
  try {
    localStorage.setItem(SKIN_TONE_STORAGE_KEY, tone);
  } catch {
    // Ignore
  }
}
