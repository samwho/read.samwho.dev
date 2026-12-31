export const defaultVoice = "Reuben";
const catalogue = [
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
export const groups = catalogue.map(([label, names]) => [
  label,
  names.map((name) => ({ name, id: name })),
]);
export const voices = new Map(catalogue.flatMap(([, names]) => names.map((name) => [name, name])));
