# tear landing page: concepts

The landing page has one job: pull people in, make them curious, make them laugh, then send them to the docs. Every concept here follows the same plan. First the page looks normal. Then tear starts testing it. Then things go wrong in a way that shows something tear really does. Finally the page puts itself back together around the call to action.

Shared calls to action: **Read the docs** → `/tear-docs/` (linked relatively, `../../../tear-docs/` from a variant) and **GitHub** → https://github.com/anomalyco/tear.

Visual language comes from the tear brand and visualizer: a dark ink background, cyan for "tear is acting", red for "invariant violated", amber for "never taken", and fanfold printer paper (cream `#eee99c`, lime `#cfdd53`, magenta print `#a03860`, plum `#21182d`) for anything torn.

---

## 1. This Page Is Under Test

**Pitch.** You land on a clean, slightly smug hero section. A second later a terminal slides up, `$ tear test landing-page`, and a ghost cursor starts using the page: clicking, scrolling, resizing, double-clicking. Every action is logged as a chip. Within seconds it finds real-looking bugs in the page you're reading: the headline overflows, the button splits in two when double-clicked and then fissions into 64 buttons, and a word falls out of its box.

**The joke.** The page was confidently built. tear finds three bugs in it in eight seconds, and the bug report is unbearably calm ("expected 1 button, got 64").

**Motion.** A ghost cursor on a path, button fission, a word dropping with gravity, red invariant outlines that pulse, then a log of 48 steps collapsing into 2.

**Tie to tear.** Model-based testing: the model says there is one CTA button. A guided run of generated actions, an invariant breaks, the failure shrinks, and you get a replay token.

**Call to action.** The page heals and says: "That was our page. Yours is next." It's followed by Read the docs and GitHub.

## 2. Shrink Ray

**Pitch.** A wall of 4,812 bank operations streams across the screen like a stock ticker having a panic attack. A failure siren goes off. A retro shrink ray swings in and zaps the wall in passes, halving it, then halving it again, while the counter drops from 4,812 to 2,406 to 1,203 and finally to 2. Two giant chips are left: `deposit 1` and `withdraw 1`, then `expected Ok, got Insufficient`.

**The joke.** Thousands of steps of chaos boil down to the most embarrassing two-line bug imaginable. Then the CTA button dodges your cursor, and tear shrinks *your* failed click attempts to "1 step: click(button)". The button gives up.

**Motion.** A scrolling chip wall, a ray gun with a charge-up glow, vaporizing chips as particles, a counter slamming downward, and a dodging button.

**Tie to tear.** Shrinking, step-framed, to the smallest sequence that still fails.

**Call to action.** The shrunk button, ashamed, lets you click it. It's labelled "Read the docs".

## 3. The Shredder

**Pitch.** The page is a sheet of fanfold printer paper, with sprocket holes and green-bar stripes, feeding out of a dot-matrix printer. The hero line prints. Then a fuzzer grabs it and tears it into vertical strips. The strips flutter, swap, mutate their letters (`tear finds bugs` → `t3ar f!nds bvgs`) and reassemble wrong ("bugs find tear"). An invariant flags the word order, and the strips snap back.

**The joke.** The fuzzer is enthusiastic and wrong in increasingly creative ways, and the page keeps the receipts.

**Motion.** A printer feed, strip physics, letter mutation, and a scroll-driven tear along each perforation as you move down.

**Tie to tear.** Generators produce weird inputs, a property says what must hold, and shrinking returns the smallest mutation that breaks it.

**Call to action.** The last perforated sheet tears off to reveal the CTA printed underneath.

## 4. Cut the Cord

**Pitch.** A chat app. "What is tear?" is asked. *Helpful-o-Tron 9000* starts streaming an answer over a glowing cable from the "LLM API" box: "tear is a testing toolkit that—". A pair of scissors snips the cable. The app proudly keeps the half reply. tear flags it. The bot retries, more desperate each time: "As I was saying—", "PLEASE let me fin—", "ok I'll talk REALLY FAST teariesa—".

**The joke.** The bot's slow emotional collapse, one stream chunk at a time. Finally it manages to stream only two words, "Read the d—", which become the half-cut CTA button and then heal.

**Motion.** A streaming cursor, a pulsing cable, scissors snipping on a spring, letters falling off the cut end, and a red violation banner.

**Tie to tear.** External services belong in the model. tear stands in for the LLM API, cuts connections mid-stream, and catches the app keeping half a reply.

**Call to action.** The healed button, plus "your app keeps half replies too, probably."

## 5. Rewind

**Pitch.** A perfectly normal fake product page, *Acme Bank: the safest bank*, gets tested. A race between two withdrawals takes the balance negative, the page cracks, and its blocks fall into a heap with physics. Then a replay token drops in. Press it and the whole page VHS-rewinds, with every block flying back up, and then destroys itself again, frame for frame. A scrubber lets you drag time back and forth.

**The joke.** "Same bug. Same frame. Every time. Replayed 4 times, identical 4 times. Your flaky test could never."

**Motion.** Deterministic seeded physics on a fixed timestep (so scrubbing really is replaying), VHS tracking lines, and a reverse-playback chroma split.

**Tie to tear.** The deterministic VM and replay tokens: races, clocks and randomness are exactly replayable.

**Call to action.** After the second identical crash, the CTA lands on top of the rubble.

## 6. Chaos Monkey (your cursor)

**Pitch.** Your cursor becomes the chaos monkey. Everything it touches comes loose, falls, bounces and piles up. Press **Stop** and tear reads back everything you did, 212 actions, and shrinks it while you watch: "1 step: hover(nav). That's what broke it." A ghost cursor replays your chaos exactly.

**The joke.** You did all the destruction, and tear says most of it was irrelevant.

**Motion.** A full rigid-body pile-up, a recorded path drawn as a trail, then replay.

**Tie to tear.** Generated action sequences, shrinking and replay, with the user as the generator.

**Call to action.** "You're a natural. Now let tear do it to your app."

## 7. The People v. Bug #4471

**Pitch.** A courtroom. The defendant is a tiny bug in a tiny tie. The prosecution (tear) presents Exhibit A, a 3,000-step trace, which the judge refuses to read. tear shrinks it in court, and the gallery gasps at each pass. Witnesses take the stand: *The Clock* ("I was at 11:59:59.999, I swear"), *Race Condition* (who answers before being called). The verdict is stamped with a replay token.

**The joke.** Legal-drama clichés applied with total seriousness to a two-step off-by-one.

**Motion.** Gavel slams with screen shake, a stamp, a scrolling transcript, and the shrink as a gavel-timed sequence.

**Tie to tear.** Shrinking, replay tokens, races and the virtual clock.

**Call to action.** "The court finds the defendant reproducible." Read the docs / GitHub.

## 8. Turtles All the Way Down

**Pitch.** The page shows a browser window running tear against this page. Inside it, a smaller window runs tear against *that*. The camera zooms in forever. Each level is testing the level above, and each finds a slightly dumber bug. Eventually a model complains that it is modelling itself.

**The joke.** The recursion keeps going, and the bugs it finds get pettier at every level.

**Motion.** An infinite zoom loop with nested frames, plus a depth counter.

**Tie to tear.** Models of public surfaces. You don't model internals; you drive what users see.

**Call to action.** The zoom finally bottoms out on a tiny page that only says "Read the docs".

## 9. Race Day

**Pitch.** A horse race, commentated live. Two threads, *Thread A* and *Thread B*, race to write the same balance. The photo finish shows both winning. tear replays the race in the deterministic VM: the same seed, the same photo, every time, and then it schedules every interleaving like a betting board.

**The joke.** A sports commentator having a breakdown about memory ordering.

**Motion.** Galloping sprites, a camera pan, a photo-finish freeze frame, and a scheduling grid.

**Tie to tear.** The deterministic VM serializes syscalls, so races replay exactly.

**Call to action.** "Place your bets. Or don't: tear already knows."

## 10. Haunted Coverage

**Pitch.** The page has ghost buttons that nobody ever pressed: "177 choices never taken". They float around begging to be clicked, glowing amber. Every one you press turns cyan and the coverage bar fills. The last one is the CTA.

**The joke.** Neglected UI paths with feelings.

**Motion.** Drifting ghosts, a coverage bar and confetti when paths are covered.

**Tie to tear.** Coverage reporting: states, transitions, and choices never taken.

**Call to action.** The final ghost is Read the docs.

## 11. The Canary

**Pitch.** A tiny canary sits on the CTA button, singing. tear plants a known bug (a canary) to prove the test suite can catch it. Then it plants more. The page fills with canaries. They start nesting in the layout.

**The joke.** Pest control done with live birds.

**Motion.** Canaries hopping between elements, a nest growing in the nav, and a "suite still bites ✓" badge.

**Tie to tear.** Canaries: planted bugs that prove the tests actually catch things.

**Call to action.** The canary carries the CTA button in its beak.

## 12. The Meltdown (escalation endgame)

**Pitch.** Every concept at once. The page is torn in half like paper, and you can grab it and pull. Chat cables are cut, a shrink ray fires, the race runs, and the whole thing rewinds. At the end tear presents its finding with complete calm: "Shrunk to 1 step: you opened the page."

**The joke.** Maximum destruction, minimal reproduction.

**Motion.** All of it.

**Tie to tear.** All of it: models, generated actions, shrinking, replay, races, the VM and LLM stand-ins.

**Call to action.** The two halves of the page are stitched back together with the CTA as the stitch.

---

## Escalation plan

- **Round 1:** prototypes of 1 (Under Test), 2 (Shrink Ray), 3 (Shredder), 4 (Cut the Cord) and 5 (Rewind).
- **Round 2:** Under Test, Shrink Ray and Cut the Cord, with more layers: multiple parallel workers, the whole page as the shrink target, and many LLMs with cables you can cut.
- **Round 3:** new set pieces that combine mechanics: Chaos Monkey (the user as generator, then shrink and replay), the Courtroom, and Rewind as a race in the VM.
- **Round 4:** Turtles (infinite recursion) and The Gauntlet (a scroll-driven epic chaining every mechanic).
- **Round 5:** The Meltdown: real paper tearing you can drag, everything at once, and "you opened the page".
