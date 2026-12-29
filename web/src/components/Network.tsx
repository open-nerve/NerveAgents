/** 登录页的等距示意图。连线穿过三个节点，文字和实际状态由页面提供。 */
export function Network() {
  return (
    <svg className="network" viewBox="0 0 620 350" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="case" x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#479884" />
          <stop offset="1" stopColor="#14524b" />
        </linearGradient>
        <linearGradient id="glow">
          <stop stopColor="#66d1bd" stopOpacity=".05" />
          <stop offset=".34" stopColor="#82ffe6" />
          <stop offset=".68" stopColor="#82ffe6" />
          <stop offset="1" stopColor="#66d1bd" stopOpacity=".05" />
        </linearGradient>
        <pattern id="paper" patternUnits="userSpaceOnUse" width="80" height="44">
          <path d="M0 22 40 0l40 22-40 22Z" stroke="#b9ffed" strokeOpacity=".09" />
          <circle cx="40" r="1.3" fill="#87f9cd" fillOpacity=".35" />
        </pattern>
        <g id="node" strokeLinejoin="round">
          <path d="M-73 0v23l73 40 73-40V0" fill="#123b39" stroke="#71b7a7" />
          <path d="m0 40 73-40v23L0 63Z" fill="#195650" stroke="#71b7a7" />
          <path d="m-73 0 73-40L73 0 0 40Z" fill="url(#case)" stroke="#9adccc" />
          <path d="m-63 0 63-34L63 0 0 34Z" stroke="#c1ffed" strokeOpacity=".4" />
          <path d="m-55 22 27 15" stroke="#77c9ba" strokeWidth="3" strokeLinecap="round" />
          <g fill="#97ffcc">
            <circle cx="53" cy="22" r="3" />
            <circle cx="43" cy="27.5" r="3" />
          </g>
        </g>
      </defs>
      <path d="M0 0h620v350H0Z" fill="url(#paper)" />
      <g stroke="url(#glow)" strokeWidth="2" strokeLinejoin="round">
        <path d="m-22 279 196-107 134 74 157-86 177 97M-30 102l179 98 155-86 163 89 202-111" />
        <path d="M-10 230 136 310l93-51 78 43 80-44 80 44 170-93" />
      </g>
      <use href="#node" transform="translate(309 99) scale(.95)" />
      <use href="#node" transform="translate(309 79) scale(.95)" />
      <use href="#node" transform="translate(151 186) scale(.85)" />
      <use href="#node" transform="translate(466 186) scale(.85)" />
      <g stroke="#ccfff3" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round">
        <path d="m285 76 16-1-2 10m9 5 16-9m-196 102 15-1-1 9m8 4 15-8m278-4 15-1-1 9m8 4 15-8" />
      </g>
      <g fill="#b8ffdf">
        <circle cx="241" cy="134" r="4" />
        <circle cx="386" cy="159" r="4" />
        <circle cx="87" cy="220" r="3" />
        <circle cx="515" cy="174" r="3" />
      </g>
      <g transform="translate(308 248)" stroke="#a8ffe1" strokeLinejoin="round">
        <path d="m-49-4 49-27L49-4v13L0 36-49 9Z" fill="#299782" />
        <path d="M-49-4 0-31 49-4 0 23Z" fill="#90f7cd" />
        <path d="m-20-2 12 8 13-21 11 7" stroke="#075449" strokeWidth="4" strokeLinecap="round" />
      </g>
    </svg>
  )
}
