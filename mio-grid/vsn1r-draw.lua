-- LCD draw event (element 13). Source of truth is vsn1r-grid-config.json —
-- import that in Grid Editor instead of pasting this. See vsn1r-display.lua
-- for all event blocks and the LED architecture notes (knob arc = level fill,
-- red when muted; key LEDs mirror sx/ox selection on layer 2).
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
