These are the VSN1R Grid module event scripts, kept in sync with
mio-grid/vsn1r-grid-config.json (the loadable Grid Editor profile — that file
is the source of truth; import it via Grid Editor rather than pasting these).
Each event block has an 899-character limit in Grid Editor (the 999 noted
earlier was wrong). Current usage: setup 881, draw 835 — the setup event has
18 chars of headroom. CC83 carries an optional 4-bit source mask (`sm`, bits
0-3, decoded with `B={1,2,4,8}` and `sm//B[i]%2>0` to avoid bitwise operators);
CC70 resets `sm = B[x+1] or 0` so hosts that never send CC83 keep working
unchanged.

Level control is NATIVE MIDI, not EUCON: the knob (element 8, "VOLUME") is an
absolute endless (0-127) sending CC40 ch1; grid-bridge forwards it to the
"MIO Bridge" virtual port, which MIOConsole3d maps to Monitor > MC > Gain
(Set, Min -97, Max 30 → exactly 1.00 dB per CC step). grid-bridge echoes the
actual gain back as CC82 so the knob's internal value stays in sync — applied
directly in midirx_cb below (element 8's timer event never fires; do not put
logic there).

Names are LIVE, not hardcoded: grid-bridge pushes every source/output name
over MIDI whenever MIOConsole3d renames something (and re-pushes every 30 s
so a module reboot self-heals). Protocol: CC80 = slot select, CC81 = one
ASCII char per message (32-126), CC81 value 0 = commit slot — deliberately
NO redraw per commit: 26 back-to-back redraws per 30 s name push stalled the
module and dropped/delayed switch CCs (intermittent frozen display, seen
2026-07-03). New names appear on the next CC72-resend redraw (≤1 s).
Slot -> array via nt={sf,df,sn,dn}: table = slot//8+1, index = slot%8+1.
0-7 sf (source full names, computer-truncated to 18 chars), 8-15 df (output
full names, 18 chars), 16-23 sn (source short codes, computer-derived,
4 chars, first 4 used), 24-31 dn (output short codes, first 3 used).
grid-bridge always sends every used slot, so removed entries clear to "".
Short-code rows center approximately at 7 px/char half-width (~14 px glyphs
at size 15) — the LCD font is proportional, so this is close but not exact.

LCD SETUP EVENT (element 13):
lcd_set_backlight(255)
lcd=element[13]
F=function(...)lcd:draw_area_filled(...)end;T=function(...)lcd:draw_text_fast(...)end
G=function()event_trigger(0,6)end;B={1,2,4,8}
sx=127;ox=127;sm=0;lb=0;li=0;lt=0;ni=0;ng=1;nb=""
sn={};sf={};dn={};df={};nt={sf,df,sn,dn}
k={0,0,0};w={255,255,255};c={90,195,239};p={122,42,245};g={43,215,30};gd={15,70,12};r={220,36,32};a={184,132,18}
self.midirx_cb=function(_,h,e)local q,x,b=e[3],e[4],e[4]>63 if h[1]==13 and e[2]==176 then if q==70 then sx=x;sm=B[x+1]or 0;G() elseif q==71 then ox=x;G() elseif q==72 then lb=x;G() elseif q==73 then li=x elseif q==74 then lt=x elseif q==75 then ng=x==0 elseif q==76 then mu=b;G() elseif q==77 then dm=b;G() elseif q==78 then mo=b elseif q==79 then ok=b elseif q==80 then ni=x;nb="" elseif q==81 then if x>31 then nb=nb..string.char(x) else nt[ni//8+1][ni%8+1]=nb end elseif q==82 then element[8]:endless_value(x) elseif q==83 then sm=x;G() end end end
F(0,0,319,239,k);lcd:draw_swap()

LEDs are driven from the draw event below (element 8's timer event never
fires — the old knob-timer LED code was dead and has been retired to a bare
tick). IMPORTANT — LED hardware addressing (FW >= 1.4.0 remapped VSN1 LEDs;
led_value takes a HARDWARE index, not an element index; see grid-fw
esp32s3/main/grid_esp32s3.c, grid_module_vsnx_ui_init): on the VSN1R the
knob's 5 arc segments are hardware LEDs 0-4 (one led_value each — a fill is
computed per segment) and the key LEDs are element+10, i.e. hardware LEDs
10-17. led_address_get(element,n) / glag resolves these at runtime if ever
needed. Knob arc: layer 2 purple ({130,20,255}, set in element 8's encoder
setup) fills with the monitor level (segment j lit when lb*5 > j*127), layer
1 red ({255,0,21}, set in element 8's button setup) paints all 5 segments at
255 when muted. Key LEDs mirror selection on layer 2 (layer 1 keeps the
built-in press flash): elements 0-3 light when their index == sx (first four
sources), elements 4-6 when index-4 == ox (first three outputs); each key
lights in its own glc color. Element 7 ("DIM") lights when dim is engaged (hw LED 17, layer 2).
LAYER COLORS (firmware simplecolor.lua): self:glc(-1,...) resolves the layer
from the event it runs in — button events color layer 1, encoder/endless
events layer 2 — so a key's normal color block only colors layer 1. Each
mirrored key's button event therefore ALSO carries an explicit
self:glc(2,{{0,0,0,1},{r,g,b,1}}): layer 2 in the key's own color with a
black minimum, so phase 0 (unselected) adds no glow and phase 255 (selected)
is full color. A single-color glc builds a min/mid/max curve of color/20,
color/2, color — that's the faint resting glow on layer 1.
sx/ox == 127 (none) blanks the row. grid-bridge re-sends all CCs every
second, so LEDs self-heal within ~1 s of a module reboot.

DRAW EVENT (element 13):
F(0,0,319,239,k)
for i=1,4 do x=8+(i-1)*77;local s=sm//B[i]%2>0;if s then F(x,9,x+67,54,c)end;led_value(i+9,2,s and 255 or 0);z=sn[i]or"";T(z,x+33-#z*7,25,15,w)end
T(sf[sx+1]or"--",14,72,15,w)
db=(ng and"-"or"")..li..(lt>0 and"."..lt or"").."dB";T(db,300-#db*30,72,32,mu and r or w)
F(14,130,304,136,ok and gd or r);f=290*lb//127;if f>0 then F(14,130,14+f,136,mu and r or g)end
T(df[ox+1]or"--",14,151,14,w);if mo then F(254,149,306,164,c);T("MONO",264,152,8,w)end;if mu then F(254,166,306,181,r);T("MUTE",264,169,8,w)end
for i=1,3 do x=8+(i-1)*72;local s=(i-1)==ox;if s then F(x,184,x+64,226,p)end;led_value(i+13,2,s and 255 or 0);z=dn[i]or"";T(z,x+32-#z*7,202,15,w)end
if dm then F(232,184,307,226,a);T("DIM",250,202,12,w)end
for j=0,4 do led_value(j,2,lb*5>j*127 and 255 or 0);led_value(j,1,mu and 255 or 0)end;led_value(17,2,dm and 255 or 0)
lcd:draw_swap()
