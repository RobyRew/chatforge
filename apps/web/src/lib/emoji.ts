/**
 * The emoji the picker offers, grouped as on a phone keyboard, each with a few search words. A curated set rather
 * than the full Unicode list: no data file to download, and every entry renders on current Apple, Google and
 * Microsoft fonts. Recently used emoji are kept per device.
 */
export interface EmojiGroup {
  id: string;
  label: string;
  icon: string;
  items: Array<[emoji: string, words: string]>;
}

const g = (id: string, label: string, icon: string, src: string): EmojiGroup => ({
  id,
  label,
  icon,
  items: src
    .trim()
    .split('\n')
    .map((line) => {
      const [e, ...w] = line.trim().split(' ');
      return [e!, w.join(' ')] as [string, string];
    }),
});

export const EMOJI_GROUPS: EmojiGroup[] = [
  g('smileys', 'Smileys', '😀', `
😀 grin happy smile
😃 smile happy joy
😄 laugh happy
😁 grin beam
😆 laugh squint
😅 sweat relief
🤣 rofl rolling laugh
😂 joy tears laugh
🙂 slight smile
🙃 upside down
😉 wink
😊 blush smile
😇 angel halo innocent
🥰 love hearts
😍 heart eyes love
🤩 star struck wow
😘 kiss blow
😗 kiss
😚 kiss closed
😋 yum tasty
😛 tongue
😜 wink tongue crazy
🤪 zany crazy
😝 squint tongue
🤑 money
🤗 hug
🤭 oops giggle
🤫 shush quiet
🤔 think hmm
🤐 zip quiet
🤨 raised eyebrow
😐 neutral
😑 expressionless
😶 no mouth
😏 smirk
😒 unamused
🙄 eye roll
😬 grimace
😮‍💨 exhale sigh
🤥 lie
😌 relieved
😔 pensive sad
😪 sleepy
🤤 drool
😴 sleep zzz
😷 mask sick
🤒 thermometer sick
🤕 hurt bandage
🤢 nauseated
🤮 vomit
🤧 sneeze
🥵 hot
🥶 cold freezing
🥴 woozy
😵 dizzy
🤯 mind blown
🤠 cowboy
🥳 party celebrate
🥸 disguise
😎 cool sunglasses
🤓 nerd
🧐 monocle
😕 confused
😟 worried
🙁 frown
😮 open mouth wow
😯 hushed
😲 astonished
😳 flushed
🥺 pleading puppy
🥹 holding tears
😦 frowning
😧 anguished
😨 fearful
😰 anxious sweat
😥 sad relieved
😢 cry sad tear
😭 sob crying
😱 scream
😖 confounded
😣 persevere
😞 disappointed
😓 downcast sweat
😩 weary
😫 tired
🥱 yawn
😤 triumph huff
😡 pout angry
😠 angry
🤬 cursing
😈 devil smile
👿 imp
💀 skull dead
💩 poop
🤡 clown
👻 ghost
👽 alien
🤖 robot
😺 cat smile
😹 cat joy
😻 cat heart eyes
🙈 see no evil monkey
🙉 hear no evil
🙊 speak no evil
`),
  g('people', 'People', '👋', `
👋 wave hello bye
🤚 raised back hand
✋ hand high five stop
🖖 vulcan
👌 ok perfect
🤌 pinched italian
🤏 pinch small
✌️ victory peace
🤞 crossed fingers luck
🤟 love you
🤘 rock horns
🤙 call me
👈 point left
👉 point right
👆 point up
👇 point down
☝️ index up
👍 thumbs up yes like
👎 thumbs down no dislike
✊ fist raised
👊 fist bump punch
🤛 left fist
🤜 right fist
👏 clap applause
🙌 raised hands hooray
👐 open hands
🤲 palms up
🤝 handshake deal
🙏 pray please thanks
✍️ write
💅 nail polish
💪 muscle strong
🧠 brain
👀 eyes look
👁️ eye
👄 mouth
🫶 heart hands
👶 baby
🧒 child
👦 boy
👧 girl
🧑 person
👨 man
👩 woman
🧓 older person
👴 old man
👵 old woman
🙋 raising hand
🙅 no gesture
🙆 ok gesture
💁 tipping hand
🤷 shrug
🤦 facepalm
🙇 bow
👮 police
👷 construction worker
💂 guard
🕵️ detective
👩‍⚕️ doctor health
👩‍🍳 cook chef
👩‍🎓 student graduate
👩‍💻 technologist developer
👩‍🏫 teacher
🧑‍🚀 astronaut
🦸 superhero
🧙 mage wizard
🧚 fairy
🧛 vampire
💃 dance woman
🕺 dance man
🚶 walk
🏃 run
👫 couple
💑 couple heart
👪 family
`),
  g('nature', 'Animals & nature', '🐶', `
🐶 dog puppy
🐱 cat kitten
🐭 mouse
🐹 hamster
🐰 rabbit bunny
🦊 fox
🐻 bear
🐼 panda
🐨 koala
🐯 tiger
🦁 lion
🐮 cow
🐷 pig
🐸 frog
🐵 monkey
🐔 chicken
🐧 penguin
🐦 bird
🐤 chick
🦆 duck
🦅 eagle
🦉 owl
🦇 bat
🐺 wolf
🐴 horse
🦄 unicorn
🐝 bee
🐛 bug
🦋 butterfly
🐌 snail
🐞 ladybug
🐢 turtle
🐍 snake
🦖 dinosaur t-rex
🐙 octopus
🦀 crab
🐠 fish tropical
🐬 dolphin
🐳 whale
🦈 shark
🐘 elephant
🦒 giraffe
🐑 sheep
🐐 goat
🐾 paw prints
🌵 cactus
🎄 christmas tree
🌲 evergreen tree
🌳 tree
🌴 palm tree
🌱 seedling plant
🌿 herb
🍀 clover luck
🍁 maple leaf autumn
🍂 fallen leaves
🌷 tulip
🌹 rose
🌺 hibiscus
🌸 cherry blossom
🌼 blossom
🌻 sunflower
🌞 sun face
🌝 full moon face
🌙 crescent moon night
⭐ star
🌟 glowing star
✨ sparkles
⚡ lightning zap
🔥 fire lit
🌈 rainbow
☀️ sun
⛅ cloud sun
☁️ cloud
🌧️ rain
⛈️ storm thunder
❄️ snowflake cold
☃️ snowman
🌊 wave ocean
💧 droplet water
`),
  g('food', 'Food & drink', '🍕', `
🍏 green apple
🍎 apple red
🍐 pear
🍊 orange tangerine
🍋 lemon
🍌 banana
🍉 watermelon
🍇 grapes
🍓 strawberry
🫐 blueberries
🍒 cherries
🍑 peach
🥭 mango
🍍 pineapple
🥥 coconut
🥝 kiwi
🍅 tomato
🥑 avocado
🍆 eggplant
🥔 potato
🥕 carrot
🌽 corn
🌶️ hot pepper chili
🥒 cucumber
🥦 broccoli
🧄 garlic
🧅 onion
🍄 mushroom
🥜 peanuts
🍞 bread
🥐 croissant
🥖 baguette
🥨 pretzel
🧀 cheese
🥚 egg
🍳 cooking fried egg
🥞 pancakes
🥓 bacon
🍗 chicken leg
🍖 meat
🌭 hot dog
🍔 burger hamburger
🍟 fries
🍕 pizza
🥪 sandwich
🌮 taco
🌯 burrito
🥗 salad
🍝 spaghetti pasta
🍜 ramen noodles
🍲 stew pot
🍛 curry
🍣 sushi
🍱 bento
🥟 dumpling
🍤 shrimp
🍙 rice ball
🍚 rice
🍰 cake shortcake
🎂 birthday cake
🧁 cupcake
🍩 donut doughnut
🍪 cookie
🍫 chocolate
🍬 candy
🍭 lollipop
🍯 honey
🍦 ice cream
🍿 popcorn
☕ coffee
🍵 tea
🧃 juice box
🥤 cup straw soda
🧋 bubble tea
🍺 beer
🍻 cheers beers
🥂 champagne toast
🍷 wine
🥃 whisky
🍸 cocktail
🍹 tropical drink
🍾 bottle celebrate
🧊 ice
`),
  g('activity', 'Activities', '⚽', `
⚽ soccer football
🏀 basketball
🏈 american football
⚾ baseball
🎾 tennis
🏐 volleyball
🏉 rugby
🎱 pool billiards
🏓 ping pong
🏸 badminton
🥅 goal
🏒 hockey
⛳ golf
🏹 archery
🎣 fishing
🥊 boxing
🥋 martial arts
🛹 skateboard
⛸️ ice skate
🎿 ski
🏂 snowboard
🏋️ weight lifting gym
🤸 cartwheel
🚴 cycling bike
🏊 swim
🧘 yoga meditate
🏆 trophy win
🥇 gold medal first
🥈 silver medal
🥉 bronze medal
🏅 medal
🎗️ ribbon
🎫 ticket
🎟️ admission tickets
🎪 circus
🎭 theater
🎨 art palette
🎬 clapper movie
🎤 microphone sing
🎧 headphones music
🎼 score music
🎹 piano keyboard
🥁 drum
🎷 saxophone
🎺 trumpet
🎸 guitar
🎻 violin
🎲 dice game
♟️ chess
🎯 bullseye target
🎳 bowling
🎮 video game controller
🧩 puzzle
🎉 party popper tada
🎊 confetti
🎈 balloon
🎁 gift present
🪅 pinata
`),
  g('travel', 'Travel & places', '✈️', `
🚗 car
🚕 taxi
🚌 bus
🚎 trolleybus
🏎️ race car
🚓 police car
🚑 ambulance
🚒 fire engine
🚚 truck
🚜 tractor
🛵 scooter
🏍️ motorcycle
🚲 bicycle
🛴 kick scooter
🚨 siren
🚃 train car
🚄 high speed train
🚇 metro subway
✈️ airplane flight
🛫 departure
🛬 arrival
🚀 rocket launch
🛸 ufo
🚁 helicopter
⛵ sailboat
🚤 speedboat
🛳️ ship cruise
⚓ anchor
⛽ fuel
🚧 construction
🗺️ map
🧭 compass
🏔️ mountain snow
⛰️ mountain
🌋 volcano
🏕️ camping
🏖️ beach
🏝️ island
🏜️ desert
🏠 house home
🏡 house garden
🏢 office building
🏥 hospital
🏦 bank
🏨 hotel
🏪 store shop
🏫 school
⛪ church
🕌 mosque
🕍 synagogue
🏰 castle
🗼 tower
🗽 statue of liberty
⛲ fountain
🎡 ferris wheel
🎢 roller coaster
🌃 night city
🌅 sunrise
🌄 sunrise mountains
🌉 bridge night
🌌 milky way
`),
  g('objects', 'Objects', '💡', `
⌚ watch
📱 phone mobile
💻 laptop computer
⌨️ keyboard
🖥️ desktop
🖨️ printer
🖱️ mouse computer
💾 floppy save
💿 cd disc
📷 camera
📸 camera flash photo
📹 video camera
🎥 movie camera
📞 telephone
☎️ phone
📺 tv television
📻 radio
🎙️ studio microphone
⏰ alarm clock
⏳ hourglass
🔋 battery
🔌 plug
💡 bulb idea
🔦 flashlight
🕯️ candle
💸 money flying
💵 dollar
💶 euro
💰 money bag
💳 credit card
💎 gem diamond
⚖️ balance scale
🔧 wrench
🔨 hammer
🛠️ tools
⚙️ gear settings
🔩 nut bolt
🧲 magnet
🔫 water pistol
💣 bomb
🔪 knife
🛡️ shield
🔮 crystal ball
💊 pill medicine
💉 syringe vaccine
🧬 dna
🔬 microscope
🔭 telescope
🧹 broom
🧺 basket
🧻 toilet paper
🚿 shower
🛁 bathtub
🔑 key
🗝️ old key
🚪 door
🛏️ bed
🛋️ couch
🧸 teddy bear
🖼️ picture frame
🛍️ shopping bags
🛒 shopping cart
✉️ envelope mail
📧 email
📦 package box
📮 postbox
📝 memo note
📁 folder
📅 calendar date
📌 pushpin pin
📎 paperclip
✂️ scissors
🖊️ pen
✏️ pencil
📚 books
📖 book open
🔖 bookmark
🔗 link
📣 megaphone
🔔 bell notification
🔕 bell off mute
🔒 lock
🔓 unlock
`),
  g('symbols', 'Symbols', '❤️', `
❤️ red heart love
🧡 orange heart
💛 yellow heart
💚 green heart
💙 blue heart
💜 purple heart
🖤 black heart
🤍 white heart
🤎 brown heart
💔 broken heart
❣️ heart exclamation
💕 two hearts
💞 revolving hearts
💓 beating heart
💗 growing heart
💖 sparkling heart
💘 cupid arrow
💝 heart ribbon
💯 hundred perfect
💢 anger
💥 collision boom
💫 dizzy star
💦 sweat drops
💨 dash
🕳️ hole
💬 speech bubble
💭 thought bubble
💤 zzz sleep
✅ check done yes
☑️ check box
✔️ check mark
❌ cross no wrong
❎ cross button
➕ plus add
➖ minus
➗ divide
✖️ multiply
❓ question
❔ white question
❗ exclamation
‼️ double exclamation
⁉️ interrobang
⚠️ warning
🚫 prohibited no
⛔ no entry
🔞 adults only
♻️ recycle
🔰 beginner
⭕ circle
🛑 stop sign
🆗 ok button
🆕 new
🆓 free
🆒 cool
🔝 top
🔙 back
🔜 soon
▶️ play
⏸️ pause
⏹️ stop
⏺️ record
⏭️ next track
⏮️ previous track
🔀 shuffle
🔁 repeat
🔊 loud speaker
🔇 muted
🎵 music note
🎶 notes music
➡️ right arrow
⬅️ left arrow
⬆️ up arrow
⬇️ down arrow
↩️ return
🔄 counterclockwise refresh
🕐 one oclock time
™️ trademark
©️ copyright
®️ registered
🏳️ white flag
🏴 black flag
🏁 chequered flag finish
🚩 red flag
🏳️‍🌈 rainbow flag
🇪🇸 spain flag
🇷🇴 romania flag
🇬🇧 united kingdom flag
🇺🇸 united states flag
🇩🇪 germany flag
🇫🇷 france flag
🇮🇹 italy flag
🇵🇹 portugal flag
🇪🇺 european union flag
`),
];

const RECENT_KEY = 'chatforge:recentEmoji';
const MAX_RECENT = 24;

export function recentEmoji(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string').slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function rememberEmoji(e: string): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...recentEmoji().filter((x) => x !== e)].slice(0, MAX_RECENT)));
  } catch {
    /* recent list just doesn't persist */
  }
}

/** Emoji whose search words start with every word of the query. */
export function searchEmoji(query: string): string[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out: string[] = [];
  for (const group of EMOJI_GROUPS) {
    for (const [e, w] of group.items) {
      const tokens = w.split(' ');
      if (words.every((q) => tokens.some((t) => t.startsWith(q)))) out.push(e);
    }
  }
  return out;
}
