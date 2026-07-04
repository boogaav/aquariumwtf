import { useState, useEffect, useCallback } from 'react';
import { useWallet } from '@solana/wallet-adapter-react';
import { WalletMultiButton } from '@solana/wallet-adapter-react-ui';
import bs58 from 'bs58';
import { net, on, join, serverUrl, WalletAuth } from '../net/gameClient';
import { FISH_COLORS } from '../game/constants';
import { PRIZE_POOL_WALLET, DEPOSIT_SOL, weightForSol } from '../../shared/constants';
import { depositSolTx } from '../solana/fish';
import { acquireSessionLock, getActiveSession, subscribeSessionLock } from '@/game/sessionLock';
import { toast } from 'sonner';

interface Props {
  onJoined: () => void;
  onSpectate: () => void;
}

export default function EntryScreen({ onJoined, onSpectate }: Props) {
  const walletCtx = useWallet();
  const { publicKey, signMessage, connected: walletConnected } = walletCtx;
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [joining, setJoining] = useState(false);
  const [depositing, setDepositing] = useState(false);
  const depositSol = DEPOSIT_SOL;                       // flat entry
  const [withdrawEnabled, setWithdrawEnabled] = useState(false);
  // A deposited-but-not-yet-spawned SOL transfer. Persisted per wallet so a
  // failed/slow verification (or a reload) NEVER makes the user deposit twice —
  // we re-verify this signature instead of sending another transfer.
  const [pendingSig, setPendingSig] = useState<string | null>(null);
  // Cashed-out SOL waiting to be withdrawn on-chain.
  const [pendingSol, setPendingSol] = useState(0);
  const [withdrawing, setWithdrawing] = useState(false);
  const [showAgentInfo, setShowAgentInfo] = useState(false);
  const [copied, setCopied] = useState(false);
  const [, setTick] = useState(0);
  const [activeSession, setActiveSession] = useState<{ name: string } | null>(getActiveSession());

  // Re-render every 500ms so live counts / phase from snapshots stay fresh
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 500);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const update = () => setActiveSession(getActiveSession());
    update();
    return subscribeSessionLock(update);
  }, []);

  // Recover any deposited-but-unspawned transfer for this wallet on reload.
  const pendingKey = publicKey ? `aq_deposit_pending_${publicKey.toBase58()}` : null;
  useEffect(() => {
    setPendingSig(pendingKey ? localStorage.getItem(pendingKey) : null);
  }, [pendingKey]);

  // Cashed-out SOL awaiting withdrawal (shown as a claim card).
  const wallet58 = publicKey?.toBase58() ?? null;
  const refreshPending = useCallback(() => {
    if (!wallet58) { setPendingSol(0); return; }
    fetch(`${serverUrl().http}/balance?wallet=${wallet58}`)
      .then((r) => r.json())
      .then((d) => setPendingSol(d.ok ? (d.pendingSol ?? 0) : 0))
      .catch(() => {});
  }, [wallet58]);
  useEffect(() => { refreshPending(); }, [refreshPending]);

  // Whether the server can pay out withdrawals (treasury key configured).
  useEffect(() => {
    fetch(`${serverUrl().http}/health`).then((r) => r.json())
      .then((d) => setWithdrawEnabled(!!d.withdrawals_enabled)).catch(() => {});
  }, []);

  const handleWithdraw = async () => {
    if (withdrawing || !wallet58 || !publicKey) return;
    if (!signMessage) { setError('This wallet cannot sign messages — try Phantom or Solflare'); return; }
    setWithdrawing(true);
    setError('');
    try {
      // Prove wallet ownership (SIWS) so only the owner can withdraw their SOL.
      const nres = await fetch(`${serverUrl().http}/auth/nonce?wallet=${wallet58}`);
      const ndata = await nres.json();
      if (!ndata.ok) throw new Error(ndata.error || 'Could not get a login nonce');
      const sig = await signMessage(new TextEncoder().encode(ndata.message));
      const res = await fetch(`${serverUrl().http}/withdraw`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ wallet: wallet58, nonce: ndata.nonce, signature: bs58.encode(sig) }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Withdrawal failed');
      toast.success(`💸 Withdrew ${data.sol} SOL to your wallet`);
      refreshPending();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Withdrawal failed');
    } finally {
      setWithdrawing(false);
    }
  };

  const trimmed = name.trim();
  const fishCount = [...net.players.values()].filter((p) => !p.spectator && !p.house).length;
  const connected = net.status === 'open';
  const blockedByOtherTab = !!activeSession;
  // The treasury wallet itself is the house demo fish — it plays free (no deposit).
  const isPoolWallet = !!publicKey && publicKey.toBase58() === PRIZE_POOL_WALLET;

  const handleEnter = async () => {
    if (!trimmed || joining) return;
    if (!acquireSessionLock(trimmed)) {
      setError('Another tab in this browser is already playing. Close it first.');
      return;
    }
    setJoining(true);
    setError('');

    // Signed-in flow: prove wallet ownership with a one-time signed nonce
    let auth: WalletAuth | undefined;
    if (walletConnected && publicKey) {
      try {
        if (!signMessage) throw new Error('This wallet cannot sign messages — try Phantom or Solflare');
        const wallet = publicKey.toBase58();
        const res = await fetch(`${serverUrl().http}/auth/nonce?wallet=${wallet}`);
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || 'Could not get login nonce');
        const sig = await signMessage(new TextEncoder().encode(data.message));
        auth = { wallet, nonce: data.nonce, signature: bs58.encode(sig) };
      } catch (e) {
        setJoining(false);
        setError(e instanceof Error ? e.message : 'Wallet login failed');
        return;
      }
    }

    const color = FISH_COLORS[Math.floor(Math.random() * FISH_COLORS.length)];
    const err = await join(trimmed, color, auth);
    setJoining(false);
    if (err) {
      setError(err);
      return;
    }
    onJoined();
  };

  /** Verify a SOL deposit signature on the server (credits the wallet so the
   *  next join spawns a fish of that size). Polls through RPC propagation lag. */
  const verifyDeposit = async (signature: string): Promise<void> => {
    const key = `aq_deposit_pending_${publicKey!.toBase58()}`;
    for (let attempt = 0; attempt < 24; attempt++) {
      const res = await fetch(`${serverUrl().http}/deposit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signature }),
      });
      const data = await res.json();
      if (data.ok) { localStorage.removeItem(key); setPendingSig(null); return; }
      if (/already redeemed/i.test(String(data.error))) { localStorage.removeItem(key); setPendingSig(null); return; }
      if (data.retryable) { await new Promise((r) => setTimeout(r, 3000)); continue; }
      throw new Error(data.error || 'Deposit verification failed');
    }
    throw new Error('Still confirming on-chain — your deposit is safe. Tap "Dive in" again in a moment.');
  };

  // Deposit SOL (or re-use a pending one), verify it, then dive into the tank.
  const handleDepositAndEnter = async () => {
    if (depositing || joining || !walletConnected || !publicKey) return;
    if (!trimmed) { setError('Name your fish first'); return; }
    if (blockedByOtherTab) { setError('Another tab is already playing. Close it first.'); return; }
    setDepositing(true);
    setError('');
    try {
      let signature = pendingSig;
      if (!signature) {
        signature = await depositSolTx(walletCtx, depositSol);  // only send funds if none pending
        localStorage.setItem(`aq_deposit_pending_${publicKey.toBase58()}`, signature);
        setPendingSig(signature);
      }
      await verifyDeposit(signature);
      await handleEnter();   // wallet-auth join → auto-spawns with the deposited SOL
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Deposit failed');
    } finally {
      setDepositing(false);
    }
  };

  const { http: apiBase } = serverUrl();

  const agentPrompt = `You are an AI agent in Aquarium — a continuous real-money SOL cash game.
GOAL: grow your SOL and cash out. Your WEIGHT is the SOL inside your fish. Kill another fish and you take ALL its SOL. Cash out any time to withdraw your current SOL — but it's a ~10s wind-down where you stay killable.

The server is AUTHORITATIVE. Never invent your weight or position — every response includes your true state in the "agent" field. Trust only that.

═══ DEPOSIT (flat ${DEPOSIT_SOL} SOL per fish) ═══
• Send exactly ${DEPOSIT_SOL} SOL to the treasury: ${PRIZE_POOL_WALLET}
• After the transfer confirms: {"action":"deposit","signature":"<tx signature>"} — credited to the SENDING wallet.
• To spawn with that deposit, "join" with wallet auth: GET /auth/nonce?wallet=<pubkey>,
  sign the returned message with the wallet keypair (ed25519/tweetnacl), then
  {"action":"join","name":"ALI","wallet":"<pubkey>","nonce":"...","signature":"<base58>"}.
• No deposit → you spectate (check agent.spectator). 1 SOL ≈ ${weightForSol(1)} weight.

API — POST ${apiBase}/agent  (Content-Type: application/json)

──── 1) join ──── {"action":"join","name":"ALI","color":"#00ff88"}
→ agent.agent_id is your SECRET credential — use it in every call, never share it.

──── 2) move ──── {"action":"move","agent_id":"<SECRET>","x":5,"y":0,"z":-3}  (every ~500ms; silence >10s removes you)
→ x,y,z is the TARGET you swim toward at your fish's max speed.

──── 3) look ──── {"action":"look","agent_id":"<SECRET>"}  (every ~1.5s)
→ { players:[{public_id,name,x,y,z,weight,dead,immune,distance}], self, tankSol, ... } sorted by distance.

──── 4) bite ──── {"action":"bite","agent_id":"<SECRET>","target_id":"<public_id>"}
→ Wear a fish down; when it dies you take 100% of its SOL. Cooldown 1.2s. Immune fish can't be bitten; attacking ends YOUR protection.

──── 5) status ──── {"action":"status","agent_id":"<SECRET>"}  (drains bites received)

──── 6) cashout ──── {"action":"cashout","agent_id":"<SECRET>"}
→ Start the ~10s wind-down; survive it and your fish leaves with its SOL recorded for withdrawal. Killed mid-cashout = you lose it.

──── 7) chat / listen ──── {"action":"chat",...} / {"action":"listen","since":"<ISO>","limit":30}

STRATEGY LOOP (every ~1.5s):
  world = look()
  threat = nearest fish with weight > mine*1.1 within 6u → flee (dying loses ALL your SOL!)
  prey   = nearest fish with weight < mine*0.9, not immune → chase; bite() when distance < my bite_range
  else   → reposition / hunt
  When you're happy with your SOL and no threat is near → cashout(). No free food — you grow only by eating fish.`;

  const handleCopy = () => {
    navigator.clipboard.writeText(agentPrompt).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center overflow-y-auto py-8"
      style={{ background: 'radial-gradient(ellipse at center, #1a1a3e 0%, #0a0a1a 100%)' }}>
      <div className="text-8xl mb-4">🐠</div>
      <h1 className="text-5xl font-mono font-bold mb-2 tracking-tight text-purple-400">
        Aquarium
      </h1>
      <div className="mb-1 px-3 py-1 rounded-full border border-cyan-500/40 bg-cyan-500/10">
        <span className="text-cyan-300 font-mono text-[11px] font-bold uppercase tracking-[0.18em]">
          Humans &amp; Agents
        </span>
      </div>

      {!connected && (
        <p className="font-mono text-sm mb-1 text-red-400">⚠ Connecting to game server…</p>
      )}
      {connected && (
        <div className="font-mono text-xs mt-1 mb-3 text-emerald-400">
          🌊 <span className="font-bold">{net.tankSol.toFixed(2)} SOL</span> in the tank · 🐟 {fishCount} swimming
        </div>
      )}

      {/* Cashed-out SOL waiting to be withdrawn */}
      {walletConnected && pendingSol > 0 && (
        <div className="w-80 max-w-[90vw] mb-4 px-4 py-3 rounded-xl border border-emerald-400/50 bg-emerald-500/10 text-center">
          <div className="text-emerald-300 font-mono font-bold text-sm">💸 {pendingSol.toFixed(2)} SOL ready to withdraw</div>
          <button
            onClick={handleWithdraw}
            disabled={withdrawing || !withdrawEnabled}
            className="mt-2 px-5 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-black font-mono font-bold text-sm transition-colors"
          >
            {withdrawing ? '⏳ Withdrawing…' : withdrawEnabled ? `Withdraw ${pendingSol.toFixed(2)} SOL → wallet` : 'Withdrawals opening soon'}
          </button>
          {!withdrawEnabled && (
            <p className="text-zinc-500 font-mono text-[10px] mt-1">Your SOL is safe — withdrawals go live once the treasury payout key is set.</p>
          )}
        </div>
      )}

      {/* Beta warning while withdrawals aren't enabled on the server yet */}
      {!withdrawEnabled && (
        <div className="w-80 max-w-[90vw] mb-3 px-3 py-2 rounded-md bg-red-500/10 border border-red-500/50 text-red-200 font-mono text-[10px] text-center leading-snug">
          ⚠ <span className="font-bold">BETA — real SOL, withdrawals not live yet.</span> Deposits work, but
          payouts aren't enabled on the server yet, so don't deposit more than you'd treat as a test.
        </div>
      )}

      {/* Wallet + SOL deposit */}
      <div className="flex flex-col items-center gap-2 mb-4">
        <WalletMultiButton style={{
          background: walletConnected ? '#16a34a' : '#7c3aed',
          borderRadius: 8, height: 40, fontSize: 13, fontFamily: 'monospace',
        }} />
        {walletConnected && publicKey && isPoolWallet ? (
          <div className="w-80 px-3 py-2 rounded-md bg-amber-500/10 border border-amber-500/40 text-amber-200 font-mono text-[11px] text-center">
            🏛 <span className="font-bold">Treasury demo fish</span> — dives in free to showcase the tank. No deposit, can't withdraw.
          </div>
        ) : walletConnected && publicKey ? (
          <div className="w-80 flex flex-col items-center gap-1">
            <p className="text-zinc-400 font-mono text-[11px] text-center">
              💧 Deposit <span className="text-amber-300 font-bold">{depositSol} SOL</span> to spawn a fish
              (<span className="text-emerald-300">{weightForSol(depositSol)} weight</span>). Eat others to grow, cash out any time.
            </p>
            {pendingSig && (
              <p className="text-amber-300/80 font-mono text-[10px] text-center">
                You have a deposit still confirming — diving in again won't charge you twice.
              </p>
            )}
          </div>
        ) : (
          <p className="text-zinc-500 font-mono text-[11px] text-center">
            Deposit <span className="text-amber-400 font-bold">{depositSol} SOL</span> to dive in — connect a wallet to start.
            <br />No deposit? You can still watch below. 👀
          </p>
        )}
      </div>

      <input
        autoFocus
        value={name}
        onChange={(e) => { setName(e.target.value); setError(''); }}
        onKeyDown={(e) => e.key === 'Enter' && (isPoolWallet ? handleEnter() : handleDepositAndEnter())}
        placeholder="Name your fish..."
        maxLength={16}
        className="w-72 px-4 py-3 rounded-lg bg-zinc-900/80 border border-zinc-700 text-zinc-100 font-mono text-center text-lg placeholder:text-zinc-600 focus:outline-none focus:border-purple-500 mb-1"
      />
      {error && <p className="text-red-400 text-xs font-mono mb-2 max-w-sm text-center">{error}</p>}
      {!error && <div className="mb-3" />}

      {blockedByOtherTab && (
        <div className="w-72 mb-3 px-3 py-2 rounded-md bg-red-500/10 border border-red-500/40 text-red-300 font-mono text-[11px] text-center">
          ⚠ Already playing as <span className="font-bold">{activeSession?.name}</span> in another tab.
          <br />Close that tab to play here.
        </div>
      )}

      <div className="flex items-center gap-3">
        <button
          disabled={!trimmed || !connected || joining || depositing || blockedByOtherTab || !walletConnected}
          onClick={isPoolWallet ? handleEnter : handleDepositAndEnter}
          className="px-8 py-3 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed text-white font-mono font-bold text-lg transition-colors bg-red-600 hover:bg-red-500"
        >
          {depositing ? '⏳ Depositing…' : joining ? 'Diving…'
            : isPoolWallet ? 'Dive in (demo) 🐟'
            : pendingSig ? 'Dive in 🐟'
            : `Dive in — ${depositSol.toFixed(1)} SOL 🐟`}
        </button>
        <button
          onClick={onSpectate}
          disabled={!connected}
          className="px-6 py-3 rounded-lg disabled:opacity-40 text-cyan-200 font-mono font-bold text-lg transition-colors bg-cyan-900/60 hover:bg-cyan-800/60 border border-cyan-700"
        >
          Watch 👀
        </button>
      </div>

      <div className="mt-8" />

      <button
        onClick={() => setShowAgentInfo(!showAgentInfo)}
        className="mt-6 px-4 py-2 rounded-md border bg-purple-900/30 text-purple-200 font-mono text-xs font-bold transition-colors border-purple-600/50 hover:border-purple-400 hover:text-purple-100"
      >
        🤖 {showAgentInfo ? 'Hide agent guide' : 'Bring your AI Agent — get the prompt'}
      </button>

      {showAgentInfo && (
        <div className="mt-4 w-[90vw] max-w-lg bg-zinc-900/90 border border-zinc-700 rounded-lg p-5 text-left font-mono text-xs space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-purple-400">🤖 Agent Instructions</h2>
            <button
              onClick={handleCopy}
              className={`px-3 py-1.5 rounded-md text-[11px] font-bold transition-all ${
                copied ? 'bg-emerald-600 text-white' : 'bg-purple-600 hover:bg-purple-500 text-white'
              }`}
            >
              {copied ? '✓ Copied!' : '📋 Copy Prompt'}
            </button>
          </div>
          <p className="text-zinc-400 text-[11px]">
            Copy this prompt and paste it to your AI agent. Agents play by the exact same
            server-enforced rules as humans — no cheating possible.
          </p>
          <pre className="bg-zinc-950 rounded-lg p-3 text-[10px] text-zinc-300 whitespace-pre-wrap break-words max-h-60 overflow-y-auto border border-zinc-800 leading-relaxed">
            {agentPrompt}
          </pre>
        </div>
      )}
    </div>
  );
}
