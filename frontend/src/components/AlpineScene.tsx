/** Original landscape for the public example and the setup masthead. */
export function AlpineScene() {
  return (
    <svg viewBox="0 0 600 300" className="absolute inset-0 h-full w-full" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <linearGradient id="alpine-sky" x2="0" y2="1"><stop stopColor="#aea5eb" /><stop offset=".56" stopColor="#f2c4c0" /><stop offset="1" stopColor="#ffdfb3" /></linearGradient>
        <linearGradient id="lake" x2="0" y2="1"><stop stopColor="#e3bfcd" /><stop offset="1" stopColor="#7372ae" /></linearGradient>
        <path id="fir" d="M0 0l-3 12 1.5-.7-4 9 2-.5-4 9 2-.6-4.5 10L-1 37v6h2v-6l9 1-4.5-10 2 .6-4-9 2 .5-4-9L3 12Z" />
      </defs>
      <rect width="600" height="200" fill="url(#alpine-sky)" />
      <circle cx="443" cy="105" r="47" fill="#fff2cd" />
      <path d="M0 105Q86 99 124 104L212 108H0M337 85q45-6 69 0m68 28 126-5v5" fill="#ffe9db" opacity=".6" />
      <g stroke="#504474" strokeWidth="1.7" strokeLinecap="round" fill="none"><path d="M307 84q7-1 10 4 2-6 10-8m9-10q6-1 8 3 2-4 7-6m-12 30q5-1 7 3 2-4 5-5" /></g>
      <path fill="#a086b6" d="M0 96 68 80 130 116 184 90 239 132 265 124 287 136 342 107 358 116 380 101 405 128 420 132 458 157 510 121 537 140 600 124V213H0Z" />
      <path fill="#f5d2ce" d="m342 107-14 18 10-6 10 5 10-8-9 3zm38-6-19 20 13-6 4 4 5-6 9 9zm-196-11-28 25 20-9 6 5 9-10 21 13z" />
      <path fill="#7966a3" d="M0 100 78 106 109 123 153 117 238 155 272 145 334 173 409 150 473 162 518 133 551 128 600 82V213H0Z" />
      <path fill="#574e89" d="m0 92 69 38 78 4 69 30 81 8 56 21 53-11 52-19 59 1 83-40v77H0Z" />
      <path fill="url(#lake)" d="M0 195h600v105H0Z" />
      <path stroke="#ffded0" strokeWidth="2" opacity=".75" d="M275 202h52m32 12h109m-56 9h68m-91 7h72m-35 10h40m-56 8h37m-72 9h53m-95-32h36m-160-15h31m10 44h84m-37 16h88" />
      <path fill="#413d74" d="M0 120 84 159 195 178 289 208H0M600 141l-80 34-96 21h176Z" />
      {[...Array(48)].map((_,i) => <use key={i} href="#fir" transform={`translate(${i*5} ${123+i*1.56+(i*7%17)}) scale(${1.1-i*.018})`} fill="#413d74" />)}
      <path fill="#292953" d="M0 184q84 18 144 64t167 52H0m600-90q-55 2-97 32t-123 58h220Z" />
      {[...Array(33)].map((_,i) => {
        const left = i < 17
        const n = left ? i : 32-i
        const scale = (left ? 3.9 : 3.35) - n*.18 - (n*7%6)*.18
        return <use href="#fir" key={i} transform={`translate(${left ? 4+n*12 : 609-n*11} ${(left ? 202 : 230)+n*5-36*scale}) scale(${scale})`} fill="#292953" />
      })}
    </svg>
  )
}
