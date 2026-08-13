const api = "DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9";
const tru = "DPvFPZgKrMpruu8AfRPDzQGgjPoAMDhduDVyP3pFfNc9";

for (let i = 0; i < api.length; i++) {
  console.log(`${i.toString().padStart(2, '0')}: API '${api[i]}' -> True '${tru[i]}' ${api[i] === tru[i] ? '' : 'DIFF'}`);
}
