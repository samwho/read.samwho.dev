// Prefer an explicit choice, even if the browser language has since changed.
// Otherwise use the first supported browser language, then the closest accent.
export function preferredVoice(saved: string | null, languages: readonly string[]) {
  if (saved && groups.some(([, names]) => names.includes(saved))) return saved;
  for (const tag of languages) {
    let locale: Intl.Locale;
    try {
      locale = new Intl.Locale(tag);
    } catch {
      continue;
    }
    const { language, region } = locale;
    switch (language) {
      case "en":
        return region === "US" || region === "CA" ? "Miles" : "Reuben";
      case "es":
        return !region || region === "ES" || region === "GQ" ? "Alba" : "Aldo";
      case "fr":
        return "Coralie";
      case "de":
        return "Anton";
      case "pt":
        return "Davi";
    }
  }
  return "Reuben";
}

export const groups: [string, string[]][] = [
  [
    "British English · Female",
    ["Bryony", "Elodie-Rose", "Freya", "Imogen", "Lottie", "Maeve", "Pippa", "Tilly"],
  ],
  ["British English · Male", ["Alfie", "Edwin", "Hugh", "Reuben", "Spencer", "Teddy", "Toby"]],
  [
    "American English · Female",
    ["Brooklyn", "Delia", "Everly", "Hadley", "Harper", "Juniper", "Marlowe", "Zoey"],
  ],
  [
    "American English · Male",
    ["Easton", "Micah", "Miles", "Preston", "Russell", "Sterling", "Trevor"],
  ],
  [
    "French · Female",
    ["Coralie", "Hélène", "Lilou", "Maëlys", "Ninon", "Noémie", "Orianne", "Solène", "Tiphaine"],
  ],
  ["French · Male", ["Arnaud", "Augustin", "Baptiste", "Jules", "Lucien", "Marius"]],
  ["German · Female", ["Annika", "Jette", "Josefine", "Jule", "Lotta", "Nele", "Svea"]],
  ["German · Male", ["Anton", "Henrik", "Leon", "Mats", "Mika", "Mirko"]],
  ["Spanish (Spain) · Female", ["Alba", "Alicia", "Candela", "Celia", "Lucía-Sol", "Nerea", "Noa"]],
  ["Spanish (Spain) · Male", ["Borja", "Guillermo", "Iker", "Izan", "Marcos", "Nuno"]],
  ["Spanish (Mexico) · Female", ["Azucena", "Danae", "Jimena", "Rebeca", "Regina", "Ximena"]],
  ["Spanish (Mexico) · Male", ["Aldo", "Lalo", "Leonel", "Nico", "Ulises", "Yael"]],
  [
    "Brazilian Portuguese · Female",
    ["Clarice", "Débora", "Flávia", "Isadora", "Manuela-Lu", "Rafaela"],
  ],
  ["Brazilian Portuguese · Male", ["Davi", "Igor", "Kauã", "Marcelo", "Otávio", "Vitor"]],
  [
    "Characters",
    [
      "Azgorath",
      "Captain Silas Blackwater",
      "Fairy Godmother",
      "Fennick the Young Elf",
      "Grub the Ogre",
      "Master Aldric",
      "Morwenna of the Deep",
      "Old Mortlake",
      "Sir Bramwell",
      "The Snow Queen",
      "The Thing Under the Stairs",
      "Vyrmathrax the Ancient",
    ],
  ],
];
