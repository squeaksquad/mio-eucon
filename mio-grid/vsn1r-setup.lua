-- LCD setup event (element 13). Source of truth is vsn1r-grid-config.json —
-- import that in Grid Editor instead of pasting this. See vsn1r-display.lua
-- for all three event blocks and the native-MIDI level architecture notes.
--
-- Names are NOT hardcoded here: grid-bridge pushes them live over MIDI
-- (CC80 = slot select, CC81 = one ASCII char per message, CC81 value 0 =
-- commit slot; deliberately NO redraw per commit — 26 back-to-back redraws
-- per name push stalled the module and dropped switch CCs. The unconditional
-- CC72-resend redraw (every 1 s) picks new names up). Slot -> array via
-- nt={sf,df,sn,dn}:
-- table = slot//8+1, index = slot%8+1. So: 0-7 sf (source full names),
-- 8-15 df (output full names), 16-23 sn (source short codes, first 4 used),
-- 24-31 dn (output short codes, first 3 used).
-- The arrays start empty and fill within a second of grid-bridge connecting;
-- grid-bridge re-pushes every 30 s so a module reboot self-heals.
lcd_set_backlight(255)
lcd=element[13]
F=function(...)lcd:draw_area_filled(...)end;T=function(...)lcd:draw_text_fast(...)end
sx=127;ox=127;lb=0;li=0;lt=0;ng=true;mu=false;dm=false;mo=false;ok=false;ni=0;nb=""
sn={};sf={};dn={};df={};nt={sf,df,sn,dn}
k={0,0,0};w={255,255,255};c={90,195,239};p={122,42,245};g={43,215,30};gd={15,70,12};r={220,36,32};a={184,132,18}
self.midirx_cb=function(self,h,e)local q,x=e[3],e[4]if h[1]==13 and e[2]==176 then if q==70 then sx=x;event_trigger(0,6) elseif q==71 then ox=x;event_trigger(0,6) elseif q==72 then lb=x;event_trigger(0,6) elseif q==73 then li=x elseif q==74 then lt=x elseif q==75 then ng=x<1 elseif q==76 then mu=x>63;event_trigger(0,6) elseif q==77 then dm=x>63;event_trigger(0,6) elseif q==78 then mo=x>63 elseif q==79 then ok=x>63 elseif q==80 then ni=x;nb="" elseif q==81 then if x>31 then nb=nb..string.char(x) else nt[ni//8+1][ni%8+1]=nb end elseif q==82 then element[8]:endless_value(x) end end end
F(0,0,319,239,k);lcd:draw_swap()
