// Contract draft (Licensing Deal) — replaces the contract branch of Make « II.3 - GEN Infos ».
// The Google Doc template holds 10 tags {{Tag}}; this module computes their values from the track
// record, its rightholders (Ayants Droits) and its main artists. Clause texts are those of the Make
// scenario, word for word, with two fixes: amounts carry the € sign and thousands separators, and the
// Fix Fee clause becomes « Intentionally Deleted » when there is no fix fee (Make always kept it).

import { F } from './airtable.js';

export const CONTRACT_TEMPLATE_ID = '1rETJKrp7kelgpnWV_sw04iQMoEo2hfCUbPnyTjF5O2s'; // « ERA Music - Licensing Agreement Template (FINAL) »
export const CONTRACTS_FALLBACK_FOLDER = '1-19s6NrLqMlDRo164KpsciV1G5ZHMKav';       // folder Make wrote to, used only when the release has no Drive folder

const DELETED = 'Intentionally Deleted';

const OPTION_CLAUSE = `If the Master Recordings delivered pursuant to the article “Delivery of Master Recordings” achieve either:

1. a cumulative total of 3 million streams across all recognized music streaming platforms (including but not limited Spotify, Apple Music, YouTube, Amazon Music, Tencent) on the first 3 years from release date, or

2. at least 1.5 million streams on the Spotify platform within a bi-annual (period of each year between January 1 and July 31 and August 1 to December 31) during the first 3 years from release date,

then the Licensee shall be granted an exclusive option to negotiate and conclude, on substantially the same terms, a licensing agreement for the Optional Master Recordings. The Licensee may exercise this option for distribution, licensing, sub-licensing, including but not limited to, in collaboration with its Warner Music Affiliates.

8.2	Option Period: This option shall be valid for a period of 3 months following the date on which the Master Recording reaches the defined performance threshold.

8.3.      	Exercise of Option: To exercise this option, Licensee must provide written notice to Licensor within 30 days of reaching the performance threshold, specifying its intent to negotiate the rights for the Optional Master Recordings. Following such notification, the Licensor agrees to enter into exclusive negotiations with Licensee for a period not exceeding 60 days to conclude an agreement on the terms of distribution for the Optional Master Recordings.

8.4.      	Offer Conditions: Any offer made by Licensee under this option shall be in line with market conditions at that time, taking into account the Licensor’s reputation, success, and commercial potential in the industry.

8.5.        Non-Exclusivity after Option Period: Should Licensee choose not to exercise this option within the allocated time frame, or if the parties fail to reach an agreement within the sixty 60 day negotiation period, the Licensor shall be free to negotiate and conclude a contract with any other label or distributor for the Optional Master Recordings, subject to the Licensee’s Right of Last Refusal as defined below.

8.6. 	Licensee’s Right of Last Refusal: If Licensor receives a written offer from a third party to license the rights to the Optional Master Recordings (the “Third-Party Offer”), the Licensor shall notify the Licensee in writing of the material and conditions of such offer (the “Third-Party Offer Notice”). Within 30 days following Licensee’s receipt of the Third-Party Offer Notice, the Licensee shall notify the Licensor in writing of its decision whether to accept the terms set forth therein.

If the Licensee accepts the terms, the rights specified in the Third-Party Offer Notice shall be granted to the Licensee, subject to the Licensee making any payment to the Licensor required at that time by the terms of the Third-Party Offer Notice, and the parties shall execute documentation reflecting such terms.

If the Licensee elects not to acquire the rights specified in the Third-Party Offer Notice (or fails to respond within the thirty (30) day period), then the Licensor may dispose of such rights, but only to the third party named in the Third-Party Offer Notice and only upon the exact material terms and conditions set forth therein (or terms less favourable to the Licensor).

8.7.	Warranties and Indemnities: The Licensor warrants that it holds all necessary rights over their musical works to grant this option and agrees to indemnify Licensee for any loss resulting from a breach of this warranty.

8.8.	Licensor's Refusal and Liquidated Damages: In the event that the Licensee validly exercises the Option, and the Licensor subsequently refuses to negotiate in good faith or to conclude the licensing agreement pertaining to the Optional Master Recordings on the stipulated substantially similar terms, the Licensor shall be liable to pay the Licensee fixed and final liquidated damages in the amount of €15,000. This sum shall be payable immediately upon written demand from the Licensee.`;

const advanceClause = (amount) => `Subject to the full execution of this Agreement and Licensor fulfilling all its material obligations hereunder, Licensee agrees to pay to Licensor the following advance(s):

1. For the Master Recordings to be delivered according to the provision “Delivery of Master Recordings”, a single advance of ${amount}.

2. In the event Licensee duly exercises its option right according to the provision “Option”, for the Optional Master Recordings, a single advance of ${amount}.

10.2	All advance payments are non-returnable, but fully recoupable against all royalties (excluding mechanical royalties and other publishing payments) due to Licensor according to the Agreement. All advances / recording funds and any other sums paid to Licensor or to third parties on behalf of the Licensor (including without limitation any recording costs and Master creation costs, mixing, mastering and side-Licensor costs, video costs, artwork costs and tour support) are 100% recoupable from Licensor's share of Royalties for the specific Master Recording to which they relate. For the avoidance of doubt, costs associated with one Master Recording shall not be recoupable from royalties generated by other Master Recordings.`;

const fixFeeClause = (amount) => `In consideration for Licensee’s commitment under this Agreement, and entirely separate from and in addition to any royalties payable by Licensee to Licensor, Licensee shall be entitled to receive a fixed, non-refundable fee (the “Fix Fee”). The amount of the Fix Fee shall be ${amount} (excluding VAT or applicable sales tax)

A separate Fixed Fee, in the amount specified above, shall become due and be deemed earned by Licensee upon the delivery by Licensor in accordance with the provision « Delivery of Master Recordings », of each of the following: (a) The initial set of Master Recordings required to be delivered under this Agreement; and (b) Each subsequent set of Optional Master Recordings required to be delivered following Licensee's valid exercise of its Option(s) under the provision “Option”.`;

const euro = (n) => '€' + Number(n).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(Number(n)) ? 0 : 2, maximumFractionDigits: 2 });
const pct = (n) => String(Math.round(n * 100) / 100).replace('.', ',');   // template writes « 16,8% »
const plain = (v) => String(v ?? '').replace(/\*\*|__|\\/g, '').replace(/\s*\n+\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();
const usDate = () => {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date()).split('-');
  return `${m}/${d}/${y}`;
};

// Returns { tags, missing, warnings }. missing = blocking (no draft), warnings = draft made, check them.
export function contractTags(track, people, artists) {
  const f = track.fields || {};
  const missing = [];
  const warnings = [];

  const cut = Number(f[F.track.masterCut]);
  const hasCut = f[F.track.masterCut] !== undefined && f[F.track.masterCut] !== null && Number.isFinite(cut) && cut >= 0 && cut <= 1;
  if (!hasCut) missing.push('Master Cut Label');
  const option = f[F.track.option];
  if (option !== 'Oui' && option !== 'Non') missing.push('Option ?');
  if (!people.length) missing.push('Ayants droits');
  const split = String(f[F.track.splitMaster] || '').trim();
  if (!split) missing.push('Split master');

  // Money terms: the Yes / No field and the amount must agree. A contradiction blocks the draft
  // rather than guessing (a contract with an advance nobody agreed to is worse than no draft).
  const adv = Number(f[F.track.advanceAmount]) || 0;
  if (f[F.track.advance] === 'Yes' && !(adv > 0)) missing.push('AdvanceAmount (Advance = Yes)');
  if (f[F.track.advance] === 'No' && adv > 0) missing.push('Advance = No mais AdvanceAmount rempli : vide le montant ou passe Advance à Yes');
  const fee = Number(f[F.track.fixFeeAmount]) || 0;
  if (f[F.track.fixFee] === 'Yes' && !(fee > 0)) missing.push('FixFee Amount (Fix Fee = Yes)');
  if (f[F.track.fixFee] === 'No' && fee > 0) missing.push('Fix Fee = No mais FixFee Amount rempli : vide le montant ou passe Fix Fee à Yes');

  const names = artists.map(a => String(a.fields?.[F.artist.name] || '').trim()).filter(Boolean);
  if (!names.length) warnings.push('Main Artist vide : {{ArtistName}} reste vide');

  const blocks = people.map(p => {
    const pf = p.fields || {};
    const name = String(pf[F.person.name] || '').trim();
    const email = String(pf[F.person.email] || '').trim();
    const address = plain(pf[F.person.address]);
    if (!email) warnings.push(`email manquant pour ${name || p.id}`);
    if (!address) warnings.push(`adresse manquante pour ${name || p.id}`);
    return [name, `Email: ${email}`, `Address: ${address}`].join('\n');
  });

  const tags = {
    Date: usDate(),
    TrackName: String(f[F.track.name] || '').trim(),
    ArtistName: names.join(', '),
    CompoundInfos: blocks.join('\n\n'),
    MasterCutERA: hasCut ? pct(cut * 100) : '',
    MasterCutERAv2: hasCut ? pct(100 - cut * 100) : '',
    MasterCutArtistes: split,
    Option: option === 'Oui' ? OPTION_CLAUSE : DELETED,
    Advances: adv > 0 ? advanceClause(euro(adv)) : DELETED,
    FixFee: fee > 0 ? fixFeeClause(euro(fee)) : DELETED,
  };
  return { tags, missing, warnings };
}
