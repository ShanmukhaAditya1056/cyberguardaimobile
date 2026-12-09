import { useState } from 'react';

import { api } from '../lib/api.js';
import { Banner, Spinner } from './ui.jsx';

/**
 * The scam-text classifier: paste a message or page text, get a verdict.
 *
 * Shared by the Defence page's Scam Message tab and the Messages page, so
 * both run the same classifier with the same wording.
 */

const SCAM_CATEGORY = {
  fakeBank: 'Fake bank page',
  fakeUpi: 'Fake UPI request',
  fakeOtp: 'OTP harvesting',
  fakeLogin: 'Fake login page',
  fakeKyc: 'Fake KYC demand',
  fakeLottery: 'Lottery / prize scam',
  fakeInvestment: 'Investment scam',
  fakeSupport: 'Fake support desk',
  none: 'No specific category',
};

const SCAM_REASON = {
  categoryHit: (r) => `${SCAM_CATEGORY[r.category]} — matched “${r.matched}”`,
  brand: (r) => `References the brand “${r.matched}”`,
  urgency: (r) => `Pressure wording — “${r.matched}”`,
  noIndicators: () => 'No scam indicators found',
  noText: () => 'No readable text supplied',
};

export default function ScamMessageScanner() {
  const [text, setText] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await api.defense.classifyText(text);
      setResult(res.result);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="muted">
        The mobile app reads text out of a screenshot with on-device OCR. No
        browser can do that, and uploading screenshots to a cloud OCR service
        would defeat the point — so paste the text instead. The classifier that
        scores it is the same one.
      </p>

      <Banner kind="error">{error}</Banner>

      <form className="card" onSubmit={submit}>
        <div className="field">
          <label htmlFor="msg">Message or page text</label>
          <textarea
            id="msg"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Congratulations! You have won ₹25,00,000. Share OTP to claim your prize immediately."
            required
          />
        </div>
        <button type="submit" disabled={busy}>
          {busy ? <Spinner /> : 'Classify text'}
        </button>
      </form>

      {result && (
        <div className={`verdict ${result.isScam ? 'phishing' : 'safe'}`}>
          <h2>{result.isScam ? 'Likely a scam' : 'No scam indicators'}</h2>
          <p>
            <strong>{result.scamProbability}% scam probability</strong>
            {result.category !== 'none' && (
              <span className="muted"> · {SCAM_CATEGORY[result.category]}</span>
            )}
            {result.detectedBrand && (
              <span className="muted"> · references “{result.detectedBrand}”</span>
            )}
          </p>
          <ul className="list">
            {result.reasons.map((r, i) => (
              <li key={`${r.type}-${i}`} style={{ display: 'block' }}>
                {(SCAM_REASON[r.type] ?? (() => r.type))(r)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
