const api = "DPvFPZgKrMpraaSA1RPDzQGgjPoAMdHdaDVyP3pFfNe9";
const tru = "DPvFPZgKrMpruu8AfRPDzQGgjPoAMDhduDVyP3pFfNc9";

for (let i = 0; i < api.length; i++) {
  if (api[i] !== tru[i]) {
    console.log(`Index ${i}: API '${api[i]}' -> True '${tru[i]}'`);
  }
}
