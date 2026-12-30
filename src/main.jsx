import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, updateProfile } from 'firebase/auth';
import { doc, getDoc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { auth, db, firebaseConfigured } from './firebase';
import './styles.css';

function makeAccountNumber() {
  return String(Math.floor(1000000000 + Math.random() * 9000000000));
}

async function createUserProfile(user, displayName) {
  // The account-number reservation and user profile are committed atomically.
  // A Firestore document ID guarantees that two users cannot reserve the same number.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const accountNumber = makeAccountNumber();
    const accountRef = doc(db, 'accountNumbers', accountNumber);
    const userRef = doc(db, 'users', user.uid);
    try {
      await runTransaction(db, async (tx) => {
        const [accountSnap, userSnap] = await Promise.all([tx.get(accountRef), tx.get(userRef)]);
        if (userSnap.exists()) return;
        if (accountSnap.exists()) throw new Error('ACCOUNT_NUMBER_TAKEN');
        tx.set(accountRef, { uid: user.uid, createdAt: serverTimestamp() });
        tx.set(userRef, {
          uid: user.uid,
          email: user.email,
          displayName: displayName || user.email?.split('@')[0] || 'MUFA Member',
          accountNumber,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          profileVersion: 1,
        });
      });
      const saved = await getDoc(userRef);
      if (saved.exists()) return saved.data();
    } catch (error) {
      if (error.message !== 'ACCOUNT_NUMBER_TAKEN') throw error;
    }
  }
  throw new Error('Could not allocate a unique account number. Please try again.');
}

function miningTimestampMs(value) {
  if (!value) return 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value) || 0;
  if (typeof value._seconds === 'number') return value._seconds * 1000 + (value._nanoseconds || 0) / 1000000;
  if (typeof value.seconds === 'number') return value.seconds * 1000 + (value.nanoseconds || 0) / 1000000;
  return 0;
}

function App() {
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState('home');
  const [mode, setMode] = useState('register');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
const [miningData, setMiningData] = useState({
    balance: 0,
    totalMined: 0,
    mining: { active: false, nextClaimAt: null }
  });
  const [miningBusy, setMiningBusy] = useState(false);
  const [miningNow, setMiningNow] = useState(Date.now());
  const [dashboardTab, setDashboardTab] = useState('home');
  useEffect(() => {
    if (!firebaseConfigured) { setLoading(false); return undefined; }
    return onAuthStateChanged(auth, async (current) => {
      setUser(current);
      setProfile(null);
      if (current) {
        try {
          const snap = await getDoc(doc(db, 'users', current.uid));
          if (snap.exists()) setProfile(snap.data());
        } catch (e) { setError(e.message); }
      }
      setLoading(false);
    });
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setMiningNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  async function handleAuth(event) {
    event.preventDefault(); setError(''); setNotice(''); setBusy(true);
    const data = new FormData(event.currentTarget);
    const email = String(data.get('email') || '').trim();
    const password = String(data.get('password') || '');
    const name = String(data.get('name') || '').trim();
    try {
      if (mode === 'register') {
        const credential = await createUserWithEmailAndPassword(auth, email, password);
        if (name) await updateProfile(credential.user, { displayName: name });
        const savedProfile = await createUserProfile(credential.user, name);
        setProfile(savedProfile); setView('dashboard');
      } else {
        const credential = await signInWithEmailAndPassword(auth, email, password);
        const profileSnap = await getDoc(doc(db, 'users', credential.user.uid));
        const savedProfile = profileSnap.exists()
          ? profileSnap.data()
          : await createUserProfile(credential.user, credential.user.displayName);
        setProfile(savedProfile);
        setView('dashboard');
      }
    } catch (e) {
      const messages = {
        'auth/email-already-in-use': 'This email is already registered. Please log in.',
        'auth/invalid-email': 'Please enter a valid email address.',
        'auth/weak-password': 'Password must contain at least 6 characters.',
        'auth/invalid-credential': 'Email or password is incorrect.',
        'auth/too-many-requests': 'Too many attempts. Please wait and try again.',
        'permission-denied': 'Firestore permission denied. Check that the Phase 1 security rules are published.',
      };
      setError(messages[e.code] || e.message || 'Something went wrong. Please try again.');
    } finally { setBusy(false); }
  }

  async function handleLogout() {
    try { await signOut(auth); setView('home'); setProfile(null); setNotice('You have been logged out.'); }
    catch (e) { setError(e.message); }
  }

  async function refreshProfile(currentUser) {
    if (!currentUser || !db) return;
    const snap = await getDoc(doc(db, 'users', currentUser.uid));
    if (snap.exists()) setProfile(snap.data());
  }

  async function miningRequest(action) {
    if (!user) throw new Error('Please log in first.');

    setMiningBusy(true);
    setError('');

    try {
      const idToken = await user.getIdToken();
      const response = await fetch('/api/mining', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({ action })
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || 'Mining request failed.');
      }

      setMiningData(previous => ({
        ...previous,
        ...result,
        mining: result.mining || previous.mining
      }));

      return result;
    } catch (e) {
      setError(e.message || 'Could not connect to mining server.');
      throw e;
    } finally {
      setMiningBusy(false);
    }
  }

  useEffect(() => {
    if (!user) {
      setMiningData({
        balance: 0,
        totalMined: 0,
        mining: { active: false, nextClaimAt: null }
      });
      return;
    }

    let cancelled = false;

    (async () => {
      try {
        const idToken = await user.getIdToken();
        const response = await fetch('/api/mining', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
          },
          body: JSON.stringify({ action: 'status' })
        });

        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Mining status failed.');

        if (!cancelled) {
          setMiningData(result);
        }
      } catch (e) {
        if (!cancelled) setError(e.message || 'Could not load mining status.');
      }
    })();

    return () => { cancelled = true; };
  }, [user]);

  const miningNextClaimAt = miningTimestampMs(miningData.mining?.nextClaimAt);
  const miningRewardReady = Boolean(miningNextClaimAt && miningNow >= miningNextClaimAt);
  const miningRemainingSeconds = Math.max(0, Math.ceil((miningNextClaimAt - miningNow) / 1000));

  if (loading) return <div className="screen-center"><div className="spinner"/><span>Loading MUFA TOKEN…</span></div>;

  return <div className="app-shell">
    <header className="topbar"><a className="brand" href="#home" onClick={(e) => {e.preventDefault(); setView(user ? 'dashboard' : 'home');}}><span className="brand-mark">M</span><span>MUFA <b>TOKEN</b></span></a>
      <nav>{user ? <><button className="nav-link" onClick={() => setView('dashboard')}>Dashboard</button><button className="btn btn-outline btn-small" onClick={handleLogout}>Log out</button></> : <><button className="nav-link" onClick={() => {setMode('login');setView('auth');}}>Log in</button><button className="btn btn-gold btn-small" onClick={() => {setMode('register');setView('auth');}}>Create account</button></>}</nav>
    </header>

    {!firebaseConfigured && <div className="config-alert"><b>Firebase setup required.</b> Copy <code>.env.example</code> to <code>.env.local</code> and add your Firebase Web API key. See README.md.</div>}
    {error && <div className="alert error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss">×</button></div>}
    {notice && <div className="alert success">{notice}<button onClick={() => setNotice('')} aria-label="Dismiss">×</button></div>}

    {view === 'home' && !user && <main>
      <section className="hero"><div className="hero-copy"><div className="eyebrow"><span/> THE NEXT STEP IN DIGITAL REWARDS</div><h1>Your journey.<br/><em>Your rewards.</em><br/>Your MUFA.</h1><p className="hero-text">Join the MUFA TOKEN community and access your personal rewards dashboard with a secure account built around you.</p><div className="hero-actions"><button className="btn btn-gold" onClick={() => {setMode('register');setView('auth');}}>Get started <span>→</span></button><button className="btn btn-ghost" onClick={() => {setMode('login');setView('auth');}}>I already have an account</button></div><div className="trust-row"><span>✓ Secure sign-in</span><span>✓ Personal account</span><span>✓ Mobile ready</span></div></div>
        <div className="hero-art"><div className="orbit orbit-one"/><div className="orbit orbit-two"/><div className="coin"><span>M</span><small>MUFA</small></div><div className="float-card card-top"><span className="tiny-dot"/> YOUR DIGITAL JOURNEY</div><div className="float-card card-bottom"><span className="card-icon">✦</span><div><b>One account</b><small>Your own secure space</small></div></div></div></section>
      <section className="feature-strip"><div><span className="feature-icon">◎</span><b>Simple access</b><small>Register with your email</small></div><div><span className="feature-icon">◇</span><b>Personal dashboard</b><small>Your account, your view</small></div><div><span className="feature-icon">⌁</span><b>Built for mobile</b><small>Works across screen sizes</small></div></section>
      <footer>© {new Date().getFullYear()} MUFA TOKEN. Built for the community.</footer>
    </main>}

    {view === 'auth' && !user && <main className="auth-wrap"><section className="auth-aside"><div className="eyebrow"><span/> WELCOME TO MUFA</div><h2>{mode === 'register' ? 'Start something good.' : 'Welcome back.'}</h2><p>{mode === 'register' ? 'Create your secure MUFA TOKEN account in a few simple steps.' : 'Sign in to continue to your personal MUFA TOKEN dashboard.'}</p><div className="auth-decoration">M<span>+</span></div></section><section className="auth-panel"><button className="back-link" onClick={() => setView('home')}>← Back to home</button><h2>{mode === 'register' ? 'Create your account' : 'Log in to MUFA'}</h2><p className="muted">{mode === 'register' ? 'Enter your details to get started.' : 'Enter your email and password.'}</p>
      <form onSubmit={handleAuth}>{mode === 'register' && <label>Full name<input name="name" type="text" placeholder="Your name" autoComplete="name" maxLength="80" required/></label>}<label>Email address<input name="email" type="email" placeholder="you@example.com" autoComplete="email" required/></label><label>Password<input name="password" type="password" placeholder="At least 6 characters" autoComplete={mode === 'register' ? 'new-password' : 'current-password'} minLength="6" required/></label><button className="btn btn-gold submit-btn" type="submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'register' ? 'Create account →' : 'Log in →'}</button></form>
      <p className="switch-mode">{mode === 'register' ? 'Already registered?' : 'New to MUFA TOKEN?'} <button onClick={() => {setMode(mode === 'register' ? 'login' : 'register');setError('');}}>{mode === 'register' ? 'Log in' : 'Create an account'}</button></p><p className="fine-print">Your account is protected by Firebase Authentication.</p></section></main>}

    {user && <main className="dashboard">{dashboardTab === 'home' && <>
  <section className="home-luxury-hero">
    <div className="home-brand">
      <div className="home-gold-logo">M</div>
      <div>
        <strong>MUFA TOKEN</strong>
        <span>PREMIUM MEMBER DASHBOARD</span>
      </div>
    </div>
    <span className="home-eyebrow">WELCOME BACK</span>
    <h1>Hello, {profile?.displayName || user.displayName || 'Member'}!</h1>
    <p>Your MUFA TOKEN account overview.</p>
    <div className="home-status"><i/> ACCOUNT ACTIVE</div>
  </section>

  <section className="home-balance-card">
    <span>YOUR TOTAL BALANCE</span>
    <h2>0.00 <small>MUFA</small></h2>
    <p>Available demo balance</p>
    <div className="home-balance-mark">M</div>
  </section>

  <section className="home-account-card">
    <h3>ACCOUNT INFORMATION</h3>
    <div><span>Account Number</span><strong>{profile?.accountNumber || 'Preparing...'}</strong></div>
    <div><span>Email Address</span><strong>{user.email}</strong></div>
    <div><span>Account Status</span><strong className="home-active">● Active session</strong></div>
  </section>

  <section className="home-mining-card">
    <div>
      <span>MUFA NETWORK</span>
      <h3>Mining Overview</h3>
      <p>Your mining session is currently {miningData.mining?.active ? 'running' : 'stopped'}.</p>
      <small>1 MUFA PER 24 HOURS · SERVER VERIFIED</small>
    </div>
    <div className="home-mining-coin">M</div>
    <button onClick={() => {setDashboardTab('mining'); window.scrollTo({top:0,behavior:'smooth'});}}>
      OPEN MINING →
    </button>
  </section>

  <section className="home-quick-actions">
    <h3>QUICK ACTIONS</h3>
    <div>
      <button onClick={() => setDashboardTab('wallet')}><span>◈</span>Wallet</button>
      <button onClick={() => setDashboardTab('referral')}><span>♧</span>Referral</button>
      <button onClick={() => setDashboardTab('more')}><span>☰</span>Settings</button>
    </div>
  </section>
</>}
{dashboardTab !== 'home' && <>
<div className="tab-heading"><h2>{({mining:'MUFA Mining',wallet:'My Wallet',referral:'Referral',more:'More Settings'})[dashboardTab]}</h2><p>MUFA TOKEN member area</p></div>
<section className="module-grid">
        {dashboardTab === 'wallet' && (
  <div className="wallet-page">
    <div className="wallet-total">
      <span>AVAILABLE BALANCE</span>
      <h2>0.00 <small>MUFA</small></h2>
      <p>Your MUFA TOKEN wallet</p>
    </div>
    <div className="wallet-actions">
      <button onClick={() => setNotice('Demo Mode: No deposit has been received.')}>
        <span>＋</span>Deposit
      </button>
      <button onClick={() => setNotice('Demo Mode: No withdrawal has been made.')}>
        <span>↗</span>Withdraw
      </button>
      <button onClick={() => setNotice('Send feature is coming soon. No transfer has been made.')}>
        <span>⇄</span>Send
      </button>
      <button onClick={() => setNotice('Receive feature is coming soon.')}>
        <span>↓</span>Receive
      </button>
    </div>
    <article className="module-card wallet-history">
      <h3>Transaction History</h3>
      <div className="wallet-empty">◈</div>
      <p>No transactions yet.</p>
      <span className="coming-soon">HISTORY WILL APPEAR HERE</span>
    </article>
    <p className="wallet-demo">DEMO WALLET — NO REAL DEPOSITS OR WITHDRAWALS</p>
  </div>
)}

        {dashboardTab === 'referral' && (
  <div className="referral-page">
    <div className="referral-hero">
      <span>MUFA COMMUNITY</span>
      <h3>INVITE FRIENDS</h3>
      <div className="referral-icon">♧</div>
      <p>Grow the MUFA TOKEN community by inviting friends.</p>
    </div>

    <div className="referral-code">
      <span>YOUR REFERRAL CODE</span>
      <strong>MUFA-DEMO</strong>
      <button onClick={() => {
        navigator.clipboard?.writeText('MUFA-DEMO');
        setNotice('Demo referral code: MUFA-DEMO');
      }}>COPY CODE</button>
    </div>

    <div className="referral-stats">
      <article><strong>0</strong><span>Total Referrals</span></article>
      <article><strong>0</strong><span>Active Referrals</span></article>
      <article><strong>0.00</strong><span>Demo Rewards</span></article>
    </div>

    <button className="referral-invite" onClick={() => setNotice('Referral invitations are coming soon. No referral has been registered.')}>
      INVITE FRIENDS
    </button>

    <article className="module-card referral-history">
      <h3>Referral History</h3>
      <div className="wallet-empty">♧</div>
      <p>No referrals yet.</p>
    </article>

    <p className="referral-demo">DEMO MODE — NO REFERRAL REWARDS CREDITED</p>
  </div>
)}

        {dashboardTab === 'mining' && (
<article id="mining-section" className="module-card mining-card luxury-mining">
  <span className="mining-kicker">MUFA NETWORK</span>
  <h3>MUFA MINING</h3>
  <div className="gold-coin-stage">
    <div className="gold-coin">
      <div className="coin-inner">
        <span className="coin-star">✦</span>
        <strong>M</strong>
        <span className="coin-name">MUFA</span>
      </div>
    </div>
  </div>
  <div className="mining-balance">
    <span>YOUR MINING BALANCE</span>
    <strong>{Number(miningData.balance || 0).toFixed(2)} <small>MUFA</small></strong>
  </div>
  <p>
    {miningRewardReady
      ? 'Your 1 MUFA reward is ready to claim.'
      : miningData.mining?.active
        ? 'Mining is active. Your next reward is pending.'
        : miningNextClaimAt
          ? 'Mining is paused. Your reward timer continues.'
          : 'Start mining to begin your 24-hour reward cycle.'}
  </p>
  {miningNextClaimAt && !miningRewardReady && (
    <div className="mining-clock">
      {Math.floor(miningRemainingSeconds / 3600)}h {Math.floor((miningRemainingSeconds % 3600) / 60)}m {miningRemainingSeconds % 60}s
    </div>
  )}
  <button
    className="btn btn-gold mining-start"
    disabled={miningBusy}
    onClick={() => miningRequest(miningData.mining?.active ? 'stop' : 'start').catch(() => {})}
  >
    {miningBusy ? 'PLEASE WAIT…' : miningData.mining?.active ? 'STOP MINING' : 'START MINING'}
  </button>
  {miningRewardReady && (
    <button
      className="btn btn-gold mining-start"
      disabled={miningBusy}
      onClick={() => miningRequest('claim').catch(() => {})}
    >
      {miningBusy ? 'PLEASE WAIT…' : 'CLAIM 1 MUFA'}
    </button>
  )}
  <span className="coming-soon">1 MUFA EVERY 24 HOURS · SERVER VERIFIED</span>
  <p>Total mined: {Number(miningData.totalMined || 0).toFixed(2)} MUFA</p>
</article>
)}

        {dashboardTab === 'more' && (
  <div className="more-page">
    <div className="more-hero">
      <span>MUFA TOKEN MEMBER CENTER</span>
      <h3>ACCOUNT & SETTINGS</h3>
      <div className="more-avatar">M</div>
      <p>Manage your MUFA TOKEN account.</p>
    </div>

    <article className="more-item">
      <span>👤</span>
      <div><h3>Personal Profile</h3><p>View your account information.</p></div>
      <small>ACTIVE</small>
    </article>

    <article className="more-item">
      <span>🔐</span>
      <div><h3>Security Settings</h3><p>Account login and security.</p></div>
      <small>SOON</small>
    </article>

    <article className="more-item">
      <span>✓</span>
      <div><h3>KYC Verification</h3><p>Identity verification.</p></div>
      <small>SOON</small>
    </article>

    <article className="more-item">
      <span>Ⓜ</span>
      <div><h3>Token Information</h3><p>Learn about MUFA TOKEN.</p></div>
      <small>SOON</small>
    </article>

    <article className="more-item">
      <span>❔</span>
      <div><h3>Help & Support</h3><p>Help and account assistance.</p></div>
      <small>SOON</small>
    </article>

    <button className="more-logout" onClick={async () => {
      if (auth) await signOut(auth);
    }}>LOG OUT</button>

    <p className="more-demo">MUFA TOKEN — MEMBER ACCOUNT CENTER</p>
  </div>
)}

      </section>
</>}

      {dashboardTab === 'home' && (<div className="phase-note">
        <b>MUFA TOKEN</b>
        <span>Your account is connected. New features will become active after their secure implementation and testing.</span>
      </div>)}

      <nav className="bottom-nav">
        <button className={dashboardTab === 'home' ? 'active' : ''} onClick={() => {setDashboardTab('home'); window.scrollTo({top:0,behavior:'smooth'});}}>
          <span>⌂</span>Home
        </button>
        <button className={dashboardTab === 'mining' ? 'active' : ''} onClick={() => {setDashboardTab('mining'); window.scrollTo({top:0,behavior:'smooth'});}}>
          <span>⛏</span>Mining
        </button>
        <button className={dashboardTab === 'wallet' ? 'active' : ''} onClick={() => {setDashboardTab('wallet'); window.scrollTo({top:0,behavior:'smooth'});}}>
          <span>◈</span>Wallet
        </button>
        <button className={dashboardTab === 'referral' ? 'active' : ''} onClick={() => {setDashboardTab('referral'); window.scrollTo({top:0,behavior:'smooth'});}}>
          <span>♧</span>Referral
        </button>
        <button className={dashboardTab === 'more' ? 'active' : ''} onClick={() => {setDashboardTab('more'); window.scrollTo({top:0,behavior:'smooth'});}}>
          <span>☰</span>More
        </button>
      </nav>
    </main>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
