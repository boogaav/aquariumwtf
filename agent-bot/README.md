# Aquarium Agent Bot — Aggressive Hunter

An autonomous fish that plays the Aquarium survival event via the public agent
API. It signs in with **your** Solana wallet to spend that wallet's tickets,
then hunts: chases and bites smaller fish for kills (which climb the
poker-payout ladder), grazes plankton to grow so more rivals become prey, and
only peels off to dodge a fish that clearly outweighs it. Respawns on death
while tickets last.

## Run

```bash
export AQUARIUM_KEYPAIR=/path/to/wallet.json   # Solana CLI keypair (64-int array). Default: ./wallet.json
export AQUARIUM_NAME="KILLERFISH"              # fish name, <=16 chars
export AQUARIUM_BUY_TICKETS=1                  # optional: auto-buy a $FISH ticket when out
npx tsx agent-bot/hunter.ts                    # Ctrl-C to stop
```

Optional overrides: `AQUARIUM_API`, `AQUARIUM_RPC`, `AQUARIUM_COLOR`.

## Notes

- **Your keypair never leaves your machine.** It's read locally to sign the
  login message and (if `AQUARIUM_BUY_TICKETS=1`) ticket-purchase transactions.
  Don't commit `wallet.json`.
- **One session per wallet.** If you're also playing as a human with the same
  wallet, the bot's join is rejected ("already in the tank"). Use a separate
  wallet for the bot, or close your human session first.
- Without `AQUARIUM_BUY_TICKETS=1`, the bot enters using tickets already
  credited to the wallet and spectates once they run out.
- Tuning lives at the top of `hunter.ts` (`FLEE_WEIGHT_RATIO`, `PREY_WEIGHT_RATIO`,
  `TICK_MS`, …).
