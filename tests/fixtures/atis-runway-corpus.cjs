'use strict';
// Minimal synthetic clauses model reviewed public snapshot wording; station is provenance, not a rule selector.
// Current source: 6a51e283f9b28a9ca62d99ac54171d720594cb0d (2026-11-29 02:00Z); historical: f7aed0005215f55a432da14188153c86dfffd2e4 (2026-11-25 20:14Z).
// Row: [origin ICAO, report type, text, expected arrival IDs, expected departure IDs, optional unresolved note].
// Empty expected list means no supported unconditional list; see notes for unresolved formats.
module.exports={
 current:[
  [
    "KABQ",
    "combined",
    "ARRIVALS EXPECT VISUAL APCH RWY 26, RWY 30, RNAV VISUAL RUNWAY 26 APPROACH. DEPG RWY 26, RWY 30, RWY 21.",
    "26 30",
    "26 30 21"
  ],
  [
    "KALB",
    "combined",
    "ILS RWY 19 APCH IN USE.",
    "19",
    ""
  ],
  [
    "KATL",
    "arr",
    "SIMULTANEOUS APCHS IN USE VIS 26R, VIS 27L, VIS 28.",
    "26R 27L 28",
    ""
  ],
  [
    "KATL",
    "dep",
    "SIMUL DEPS, DEPG RWYS, 26L, 27R. XPECT RNAV OFF THE GROUND DEPTG RWY 26L.",
    "",
    "26L 27R"
  ],
  [
    "KAUS",
    "combined",
    "ARRIVALS EXPECT VISUAL APCH RWY 18L. DEPARTING 18R.",
    "18L",
    "18R"
  ],
  [
    "KBDL",
    "combined",
    "RUNWAYS 24 AND 15 IN USE, EXPECT ILS RWY 24 APCH OR RNAV RWY 15 APCH.",
    "24 15",
    ""
  ],
  [
    "KBNA",
    "combined",
    "SIMUL, VISUAL APCHS RWY 20L, RWY 20R IN USE. DEPG RWY 20C.",
    "20L 20R",
    "20C"
  ],
  [
    "KBOI",
    "combined",
    "RNAV AND VISUAL APCHS IN USE. LNDG AND DEPG RWY 28L, 28R.",
    "28L 28R",
    "28L 28R"
  ],
  [
    "KBOS",
    "combined",
    "ILS RWY 27, DEP 33L.",
    "27",
    "33L"
  ],
  [
    "KBUF",
    "combined",
    "ILS RY 32 APCH IN USE. DEPG RWYS 32.",
    "32",
    "32"
  ],
  [
    "KBUR",
    "combined",
    "ILS RWY 8 APCH IN USE. ARVNG AND DEPG RWY 8 AND RWY 15.",
    "08 15",
    "08 15"
  ],
  [
    "KBWI",
    "combined",
    "ARR ACFT EXP VISUAL APCH RWY 33L, RWY 33R. DEPG RWYS 28, 33R.",
    "33L 33R",
    "28 33R"
  ],
  [
    "KCHS",
    "combined",
    "SIMUL APCHS TO INT RWYS IN USE, VISUAL APCH RWY 33, VISUAL APCH RWY 3.",
    "33 03",
    ""
  ],
  [
    "KCLE",
    "arr",
    "ILS 24R APCH IN USE. LANDING RUNWAY 24R.",
    "24R",
    ""
  ],
  [
    "KCLE",
    "dep",
    "LANDING RUNWAY 24R. DEPARTING RUNWAY 24L.",
    "",
    "24L"
  ],
  [
    "KCLT",
    "arr",
    "SIMUL APCHS IN USE, EXPECT VISUAL APCH 19R, 19L, 18.",
    "19R 19L 18",
    ""
  ],
  [
    "KCLT",
    "dep",
    "SIMUL DEPS IN USE, EXPECT 19L, 18.",
    "",
    "19L 18"
  ],
  [
    "KCVG",
    "arr",
    "EXPECT ILS APPROACH TO RWY 18L, RWY 18C.",
    "18L 18C",
    ""
  ],
  [
    "KCVG",
    "dep",
    "DEPG RWY 18L, RWY 27.",
    "",
    "18L 27"
  ],
  [
    "KDEN",
    "arr",
    "SIMUL APPROACHES IN USE, EXPC ILS/RNAV APPROACH, RWY 34R, RWY 35L, RWY 35R.",
    "34R 35L 35R",
    ""
  ],
  [
    "KDEN",
    "dep",
    "DEPG RWY25, RUNWAY 3 4 LEFT.",
    "",
    "25 34L"
  ],
  [
    "KDFW",
    "arr",
    "SIMUL VISUAL APCH TO RWYS, 13R, 17C, 17L. LDG RWY 17C EXP LAHSO TWY B 10460 FT AVAIL, LDG RWY 18R EXP LAHSO TWY B 10100 FT AVL.",
    "13R 17C 17L",
    ""
  ],
  [
    "KDFW",
    "dep",
    "SIMUL PARL TRAFFIC DEPG RWYS 18R, 17R.",
    "",
    "18R 17R"
  ],
  [
    "KDJT",
    "combined",
    "ILS RWY 10L IN USE. LNDG AND DEPG RWY 10L, 10R, 14.",
    "10L 10R 14",
    "10L 10R 14"
  ],
  [
    "KDTW",
    "arr",
    "SIMUL VISUAL RY 21L, RY 22R USE Z LOC FREQ 111.95 APCH IN USE.",
    "21L 22R",
    ""
  ],
  [
    "KDTW",
    "dep",
    "DEPG RWY 22L ;.",
    "",
    "22L"
  ],
  [
    "KELP",
    "combined",
    "EXP VISUAL APCH RY 22, 26L, RNAV Z RY 22 APCH, RNAV Z RY 26L APCH. DEPG RWYS 22, 26L.",
    "22 26L",
    "22 26L"
  ],
  [
    "KEWR",
    "combined",
    "ILS RWY 22L APCH IN USE. DEPARTING RY 22R FROM INT W 10,150 FEET TODA.",
    "22L",
    "22R"
  ],
  [
    "KFLL",
    "combined",
    "ARRIVALS EXPECT ILS APCH RWY 10L OR 10R.",
    "10L 10R",
    ""
  ],
  [
    "KGSO",
    "combined",
    "VISUAL APCH 23R, 23L IN USE. DEPG RY 23R, RY 23L.",
    "23R 23L",
    "23R 23L"
  ],
  [
    "KIAD",
    "combined",
    "ILS/VA APCH RWY 1R, RWY 1L, VA APCH RWY 1C, RNAV Y RWY 1C, DISREGARD NOTE. LNAV PROCEDURE NOT AVAILABLE DURING SIMULTANEOUS OPERATIONS. DEPG RWY 30.",
    "",
    "30",
    "Arrival compound restriction not yet supported"
  ],
  [
    "KIAH",
    "combined",
    "ARRIVALS EXPECT ILS OR RNAV Y RY 26R, ILS OR RNAV Y RY 26L, ILS OR RNAV Y RY 27. DEPG RY 15L, RY 15R, RY 26L.",
    "26R 26L 27",
    "15L 15R 26L"
  ],
  [
    "KIND",
    "combined",
    "PARL ILS RWY 23R AND 23L APPROACHES IN USE. DEPG RWYS 23L, 23R.",
    "23R 23L",
    "23L 23R"
  ],
  [
    "KJAX",
    "combined",
    "VISUAL APPROACH RUNWAY 26, SIMULTANEOUS APPCHS TO RWY 26 AND 32 IN USE. LANDING AND DEPARTING RY 26 AND RY 32.",
    "26 32",
    "26 32"
  ],
  [
    "KJFK",
    "combined",
    "APPROACH IN USE ILS RY 31R, VISUAL APCH RY 31L. DEPG RY 31L.",
    "31R 31L",
    "31L"
  ],
  [
    "KLAS",
    "combined",
    "LANDING RWYS 26L AND 19R. DEPG RWYS 26R, 19R AND 19L.",
    "26L 19R",
    "26R 19R 19L"
  ],
  [
    "KLAX",
    "combined",
    "INST APCHS AND RNAV RNP APCHS RY 24R AND 25L, OR VCTR FOR VISUAL APCH WILL BE PROVIDED, SIMUL VISUAL APCHS TO ALL RWYS ARE IN PROG, SIMUL INSTR DEPARTURES IN PROG RWYS 24 AND 25.",
    "",
    "",
    "Compound wording and unspecified parallel departure ends"
  ],
  [
    "KLIT",
    "combined",
    "SIMUL VISUAL APCHS RWYS 22L, 18.",
    "22L 18",
    ""
  ],
  [
    "KMCI",
    "combined",
    "ARRIVALS EXPECT VISUAL APCH RWY 1R, 1L.",
    "01R 01L",
    ""
  ],
  [
    "KMCO",
    "arr",
    "SIMULTANEOUS APPCHS, VISUAL APCH RWY 35R, 36L.",
    "35R 36L",
    ""
  ],
  [
    "KMCO",
    "dep",
    "DEPG RWYS 35L, 36R, 36L.",
    "",
    "35L 36R 36L"
  ],
  [
    "KMEM",
    "combined",
    "SIMUL VISUAL APCHS IN USE RY 18L, 18R. SIMUL DEPS IN USE RY 18R 18C 18L.",
    "18L 18R",
    "18R 18C 18L"
  ],
  [
    "KMIA",
    "arr",
    "ARRIVALS EXPECT ILS RWY 9, RWY 12. RNAV OR GPS APCH RWY 8L. LDA RWY 12 TO HOLD SHORT OF RWY 9 IS 8100FT.",
    "09 12 08L",
    ""
  ],
  [
    "KMIA",
    "dep",
    "DEPG RWYS 8L, 8R. RWY 8L, RWY 8R FREQ 118.3 RWY 9, RWY 12 FREQ 123.9.",
    "",
    "08L 08R"
  ],
  [
    "KMKE",
    "combined",
    "VISUAL APCH RY 25L. LDG RY 25L. DEPG RY 25L.",
    "25L",
    "25L"
  ],
  [
    "KMSP",
    "arr",
    "VISUAL RWY 30L APCH IN USE, VISUAL RWY 30R APCH IN USE.",
    "30L 30R",
    ""
  ],
  [
    "KMSP",
    "dep",
    "DEPARTING RWY 30L, RWY 30R, RWY 17.",
    "",
    "30L 30R 17"
  ],
  [
    "KMSY",
    "combined",
    "AWDAD OLEDD AND ARR FM NW THRU SW EXP ILS RY 11. TRSSH MNSTR AND ARR FM N THRU SE EXP RNAV RY 20. DEPG RY 20.",
    "",
    "20",
    "Route-specific arrival clauses are not unconditional"
  ],
  [
    "KOAK",
    "combined",
    "ILS, AND VA, RWYS 30 AND 28R.",
    "30 28R",
    ""
  ],
  [
    "KOKC",
    "combined",
    "SIMUL VISA RWY 17L AND RWY 17R IN USE.",
    "17L 17R",
    ""
  ],
  [
    "KOMA",
    "combined",
    "ILS APCH 32R, 36 IN USE, RNAV Y GPS APCH 32L IN USE.",
    "32R 36 32L",
    ""
  ],
  [
    "KONT",
    "combined",
    "LNDG AND DEPG RY 26L AND RY 26R.",
    "26L 26R",
    "26L 26R"
  ],
  [
    "KORD",
    "combined",
    "ARR EXP VECTORS ILS RWY 27C APCH, VISUAL APCH RWY 27R, VISUAL APCH RWY 28C. DEPS EXP RWYS 22L 28R FROM NOVEMBER 5 9750 FT AVL.",
    "27C 27R 28C",
    "22L 28R"
  ],
  [
    "KPDX",
    "combined",
    "VISUAL, RWY 10L, SIMUL, VISUAL, RWY 10R APCH IN USE.",
    "10L 10R",
    ""
  ],
  [
    "KPHL",
    "arr",
    "ARRIVALS EXPECT RNAV APCH RWY 27R, OR VISUAL APPROACH RWY 35.",
    "27R 35",
    ""
  ],
  [
    "KPHL",
    "dep",
    "DEPG 27L, RWY 35.",
    "",
    "27L 35"
  ],
  [
    "KPHX",
    "combined",
    "EXPECT ILS OR VISUAL APCH RWY 26, ILS OR VISUAL APCH RWY 25L. DEPARTING RWY 25R.",
    "26 25L",
    "25R"
  ],
  [
    "KPIT",
    "arr",
    "ARRIVALS EXPECT ILS RWY 32, ILS RWY 28L.",
    "32 28L",
    ""
  ],
  [
    "KPIT",
    "dep",
    "DEPG RWY 28R, TWR FREQ 128.3.",
    "",
    "28R"
  ],
  [
    "KPVD",
    "combined",
    "ILS RWY 23 IN USE.",
    "23",
    ""
  ],
  [
    "KRDU",
    "combined",
    "EXPECT VISUAL APCH RWY 23L, 23R, 32.",
    "23L 23R 32",
    ""
  ],
  [
    "KRNO",
    "combined",
    "VISUAL APCH IN USE. LNDG AND DEPG RWY 17R, 17L.",
    "17R 17L",
    "17R 17L"
  ],
  [
    "KRSW",
    "combined",
    "VISUAL APPROACH RWY 6 IN USE.",
    "06",
    ""
  ],
  [
    "KSAN",
    "combined",
    "LANDING RUNWAY 27 LOCALIZER, VISUAL, RNAV APPROACHES IN USE. DEPG RWY 27.",
    "27",
    "27"
  ],
  [
    "KSAT",
    "combined",
    "ILS RWY 13R APCH IN USE. DEPG RWY 13R, RWY 4, RWY 13L.",
    "13R",
    "13R 04 13L"
  ],
  [
    "KSDF",
    "combined",
    "VISUAL APCH RWY 17L AND 17R. SIMUL DEPARTURES IN USE.",
    "17L 17R",
    ""
  ],
  [
    "KSEA",
    "combined",
    "ILS AND CHARTED VISUAL APPROACH RWYS 34L AND 34R, APCH IN USE. DEPG RWY 34R, DEPG ACFT PLAN AND BRIEF NUMBERS FOR BOTH RWYS 34R AND 34C. SIMUL ARRIVALS TO RWY 34L AND DEPARTURES TO RWY 34R ARE IN USE.",
    "34L 34R",
    "34R"
  ],
  [
    "KSFO",
    "combined",
    "SIMUL VISUAL APPROACH RWY 28L AND QUIET BRIDGE VISUAL RWY 28R. DEPG RWYS 1L, 1R.",
    "28L 28R",
    "01L 01R"
  ],
  [
    "KSJC",
    "combined",
    "ILS, RNAV Y, RNAV Z, FAIRGROUNDS VISUAL, RWY 30L APCHS IN USE. DEPG RWYS 30L AND 30R.",
    "30L",
    "30L 30R"
  ],
  [
    "KSLC",
    "combined",
    "SIMULTANEOUS APPROACHES IN USE, ILS RY 34R RNAV Z RY 34L OR VISUAL APCHS IN USE.",
    "",
    "",
    "Incomplete visual alternative"
  ],
  [
    "KSMF",
    "combined",
    "SIMUL VISUAL APCHS IN USE, LNDG RWYS 17R AND LEFT.",
    "",
    "",
    "Side-only shorthand unresolved"
  ],
  [
    "KSNA",
    "combined",
    "ILS RWY 20R APPROACH IN USE. LANDING AND DEPARTING RUNWAYS 20R AND 20L.",
    "20R 20L",
    "20R 20L"
  ],
  [
    "KSTL",
    "combined",
    "VISUAL APCH RY 12L, 11 IN USE, DEPG RY 12R.",
    "12L 11",
    "12R"
  ],
  [
    "KTPA",
    "arr",
    "SIMULTANEOUS VISUAL APPROACH RY 19R AND RY 19L IN USE.",
    "19R 19L",
    ""
  ],
  [
    "KTPA",
    "dep",
    "DEPG RY 19R, RY 19L. AIR CARRIER TYPE DEPARTURES EXP RY 19R FOR NOISE ABATEMENT.",
    "",
    "19R 19L"
  ],
  [
    "KTUL",
    "combined",
    "VISUAL APCHS IN USE RWY 18L, RWY 18R.",
    "18L 18R",
    ""
  ]
],
 historical:[
  ["KMEM","combined","ILS APCH IN USE RY 18L, 18R, SIMUL APCHS IN USE. SIMUL DEPS IN USE RY 18R 18C 18L.","18L 18R","18R 18C 18L"],
  ["KBUR","combined","ILS RWY 8 APCH IN USE, VISUAL APPROACHES IN USE.","08",""],
  ["KBOS","combined","ILS 22L, DEP 22R.","22L","22R"],
  ["KFLL","combined","ARRIVALS EXPECT ILS APCH RWY 10L OR 10R. DEPG RWYS RWY 10L AND 10R.","10L 10R","10L 10R"],
  ["KSFO","combined","SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 28L. DEPG RWYS 1L, 1R.","28R 28L","01L 01R"],
  ["KSFO","combined","SIMULTANEOUS CLOSELY SPACED DEPENDENT ILS RWY 28R AND ILS RWY 28L.","28R 28L",""],

  [
    "KATL",
    "arr",
    "SIMULTANEOUS APCHS IN USE, ILS 8L, ILS PRM 9R, ILS PRM 10.",
    "08L 09R 10",
    ""
  ],
  [
    "KATL",
    "dep",
    "SIMUL DEPS, DEPG RWYS, 8R, 9L.",
    "",
    "08R 09L"
  ],
  [
    "KMEM",
    "combined",
    "ILS APCH IN USE RY 36L, 36R. SIMUL DEPS IN USE RY 36L 36C 36R.",
    "36L 36R",
    "36L 36C 36R"
  ],
  [
    "KORD",
    "combined",
    "ARR EXP VECTORS ILS RWY 9C APCH, ILS PRM RWY 10C APCH, ILS PRM Y RY 10R APCH. DEPS EXP RWYS 9R FROM S S 9870 FT AVL, 10L FROM DD.",
    "09C 10C 10R",
    "09R 10L"
  ],
  [
    "KLAS",
    "combined",
    "LANDING RWYS 26L AND 1L. DEPG RWYS 1R FULL LENGTH AND 1L AT BRAVO.",
    "26L 01L",
    "01R 01L"
  ],
  [
    "KPHL",
    "arr",
    "ARRIVALS EXPECT ILS Z RWY 9R APCH, VISUAL APPROACH RWY 35.",
    "09R 35",
    ""
  ],
  [
    "KJAX",
    "combined",
    "ILS RUNWAY 8 APPROACH IN USE. LANDING AND DEPARTING RY 8 AND R Y 14.",
    "08 14",
    "08 14"
  ],
  [
    "KSTL",
    "combined",
    "VISUAL APCH RY 30R, 29 IN USE, DEPG RY 30L, 29.",
    "30R 29",
    "30L 29"
  ],
  [
    "KTPA",
    "arr",
    "ILS APCH RY 1L GPS APCH RY 1R IN USE.",
    "01L 01R",
    ""
  ],
  [
    "KTUL",
    "combined",
    "ILS APCHS IN USE RWY 36R, RNAV RWY 36L APCHS IN USE.",
    "36R 36L",
    ""
  ],
  [
    "KSMF",
    "combined",
    "RNAV APCHS IN USE, LNDG 35R, ILS RWY 35L APPROACH IN USE. DEPG RWYS 35L AND RIGHT.",
    "35R 35L",
    "",
    "Side-only departure shorthand unresolved"
  ]
],
 excluded:[
  "ILS APCH IN USE RY 18L, 37, SIMUL APCHS IN USE.",
  "ILS APCH IN USE RY 18L, RWY 18R CLOSED, SIMUL APCHS IN USE.",
  "ILS APCH IN USE RY 18L, SIMUL APCHS IN USE ONLY.",
  "RWY 18L, SIMUL APCHS IN USE.",
  "ILS 22L, DEP 37.",
  "ILS 22L, DEP 22R NOT AUTHORIZED.",
  "DEPG RWYS RWY 10L AND 37.",
  "DEPG RWYS RWY 10L AND 10R CLOSED.",
  "SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 37.",
  "SIMUL CLSLY SPCD DPNDNT ILS RY 28R AND ILS RY 28L UNAVAILABLE.",
  "NOTAMS... ILS APCH IN USE RY 18L, 18R, SIMUL APCHS IN USE.",
  "NOTAMS... ILS 22L, DEP 22R.",

  "RWY 18R CONDITION CODES 5 5 5. RWY 27 ALS OTS.",
  "NO ARR EXP RWY 18R. NO DEPS EXP RWYS 36L.",
  "ARR EXP RWY 18R CLOSED. DEPG RWY 27 NOT AUTHORIZED.",
  "IF ARR EXP RWY 18R. DEPG RWY 18R FROM INT W NOT AUTHORIZED.",
  "ARR EXP RWY 18R AND 37. DEPG RWY 00.",
  "ILS APCH IN USE RY 18.5. DEPG RWY 18.5.",
  "EXPECT 18. SIMUL APPROACHES IN USE. SIMUL DEPARTURES IN USE.",
  "RUNWAYS 24 AND 15 IN USE.",
  "XPECT RNAV OFF THE GROUND DEPTG RWY 26L.",
  "NOTAMS... ARR EXP RWY 18R. DEPG RWY 27.",
  "NOTICE TO AIR MEN. LANDING RWY 18R. DEPG RWY 27.",
  "DEPG RWY 18 FROM INT W ONLY.",
  "ARR EXP RWY 18R, USE CAUTION RWY 27.",
  "DEPG RWY 18R, TWR FREQ 118.5, RWY 27 CLOSED.",
  "RWY 27R DEPS TWY W OPERATIONS IN EFFECT.",
  "LDG RWY 17C EXP LAHSO TWY B 10460 FT AVAIL.",
  "ARR EXP RWY 18R 9750 FT AVL."
]
};
