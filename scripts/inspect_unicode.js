const api = "DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9";
const tru = "DPvFPZgKrMpruu8AfRPDzQGgjPoAMDhduDVyP3pFfNc9";

for (let i = 0; i < api.length; i++) {
  const apiChar = api[i];
  const truChar = tru[i];
  const apiCode = api.charCodeAt(i).toString(16).padStart(4, '0');
  const truCode = tru.charCodeAt(i).toString(16).padStart(4, '0');
  
  if (apiChar !== truChar || apiCode !== truCode) {
    console.log(`${i.toString().padStart(2, '0')}: API '${apiChar}' (U+${apiCode}) -> True '${truChar}' (U+${truCode})`);
  }
}
