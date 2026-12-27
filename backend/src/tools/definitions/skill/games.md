# Game design and playtesting

Describe what the player wants, what they can do, what information they have and what they stand to lose. Name the decision that should feel interesting on a second attempt. For a playable request, build a complete short session using original or authorized assets. For a tabletop design, give enough setup, rules, examples and components to play a round without a referee.

## Find the central decision

Imagine a lighthouse keeper guiding boats through fog. A sweep reveals nearby rocks but consumes the same fuel needed to signal a safe route. The player can spend fuel to reduce uncertainty or trust their memory and save it for the next boat. Sketch a single crossing. What can the player see before choosing, how soon do they see the consequence and what will they try differently next time?

Prototype that choice before adding levels, upgrades or a story. Include an opening state, one achievable goal, a clear success or failure outcome and a fast restart. Make the first obstacle safe enough to teach the controls. Introduce one complication at a time, then combine familiar challenges. Give a warning early enough to act on it.

## Turn rules into feedback

- Map each important action to an input, a visible response and a change in the game state. On touch screens, keep controls clear of moving targets. For keyboard play, allow the player to start, pause and retry without reaching for a mouse. In the lighthouse example, show the sweep radius, the fuel cost and the rocks it reveals. Keep the last known route visible long enough to support a decision.
- Distinguish scenery, hazards, rewards and interactive pieces at the intended viewing size. Pair color with shape or motion. Provide alternatives for essential sounds, adjustable volume and reduced camera shake. Keep instructions near the first place they matter.
- For turn-based play, define action order, legal moves, resource changes, ties and end conditions. Walk through a disputed move and an entire turn. For real-time play, test simultaneous inputs, collision edges, pause and resume, and the effect of differing frame rates.

## Make repeated play reliable

Keep movement speed, costs, spawn rates and difficulty adjustments easy to tune. Separate elapsed play time from rendering so a slow frame does not speed up or skip important events. On pause or lost focus, clear held inputs and avoid advancing the simulation by the full time away. On restart, reset temporary state, timers, listeners and scores while preserving intended settings or progress. Try several restarts in one session.

## Playtest a specific question

Watch a new player without coaching when possible. Record their first action, hesitation, first failure and explanation of what happened. If every player sweeps continuously, test whether fuel is abundant or hidden rocks feel impossible to predict. Change one variable and replay the same layout or random seed. Check both cautious and aggressive strategies. Separate observations from simulated play and proposed tests. Deliver launch or setup instructions, controls, win conditions and any known limits on devices or modes tested.
