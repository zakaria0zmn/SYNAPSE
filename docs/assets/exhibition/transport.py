#!/usr/bin/env python3
"""Sectional drawing of the distinct hosted and native SYNAPSE routes.
blender -b -t 3 --python-exit-code 1 --python transport.py -- transport.png
An optional second argument selects render percentage.
"""
from math import pi
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
from press import Plate
args=sys.argv[sys.argv.index("--")+1:] if "--" in sys.argv else []
g=Plate(1280,1220,int(args[1]) if len(args)>1 else 100,12.75)
g.t("SYNAPSE   /   TRANSPORT", -5.80,5.40,.34,g.subtitle,"mono",tracking=1.06)
g.t("SECTION   01",5.80,5.40,.34,g.subtitle,"mono",align="RIGHT")
g.rule_at(5.05)
g.t("Two entries. One gateway.", -5.83,3.95,1.09,f="serif")
g.t("OWNER SITE AND DIRECT MCP", -5.78,3.38,.33,g.subtitle,"mono",tracking=1.06)
g.t("CHATGPT", -4.45,2.49,.41,f="mono",align="CENTER")
g.t("PRIVATE SITE", -.95,2.49,.41,f="mono",align="CENTER")
g.t("WINDOWS GATEWAY", 3.43,2.49,.39,f="mono",align="CENTER")

# Three functional sections are joined by exposed signal rails.
# The bronze rail carries calls, and teal carries their responses.
# Unlike the relay's configured HTTPS JSON path, direct MCP ends at the gateway.
sy=.92; upper=sy+.40; lower=sy-.41
g.box("Sectioned chassis",(-.07,.85,.07),(11.36,2.26,.20),g.black,.16,shear=(.3,-.1))
g.box("Chassis undercut",(-.07,.85,.19),(11.23,2.12,.10),g.metal,.10)
g.box("Exposed path cavity",(-.07,.87,.247),(10.82,1.75,.07),g.void,.067)
for j,y in enumerate((upper,lower)):
    g.box("Recessed signal conduit",(-.07,y,.29),(10.39,.25,.085),g.black,.050)
    g.box("Continuous machined bus",(-.07,y,.36),(10.36,.075,.076),g.copper if j==0 else g.teal,.028)

# Machined openings expose continuity, not three generic floating modules.
for cx,w,title in [(-4.45,1.85,"Conversation"),(-.95,2.58,"Owner adapter"),(3.43,3.28,"Gateway")]:
    g.box(title+" bracket",(cx,1.72,.34),(w,.405,.23),g.metal,.050,shear=(.25,-.1))
    g.box(title+" bracket",(cx,.05,.33),(w,.445,.215),g.metal,.048,shear=(.25,-.1))
    g.box(title+" left strut",(cx-(w-.17)/2,sy-.03,.35),(.20,1.17,.20),g.black,.045)
    g.box(title+" right strut",(cx+(w-.17)/2,sy-.03,.35),(.20,1.17,.20),g.black,.045)
    for xx in [cx-(w-.34)/2,cx+(w-.34)/2]:
        for y in [.05,1.73]:g.fastener(xx,y,.47,.067)
    for y,m in [(upper,g.copper),(lower,g.teal)]:
        g.box(title+" coupler",(cx,y,.427),(.90,.29,.18),m,.049)
        g.box(title+" coupler inlay",(cx,y,.53),(.62,.048,.031),g.cream if y==upper else g.void,.009)

# A pair of literally exposed apertures fixes both the in/out paths to the owner check.
for y in (upper,lower):
    g.cyl("Twin relay aperture",(-.95,y,.609),.114,.09,g.void,.016,48)
    g.cyl("Twin relay inset",(-.95,y,.663),.053,.038,g.copper if y==upper else g.teal,.013,32)
g.box("Gateway inlet block",(4.83,.49,.36),(.63,1.55,.28),g.black,.061)
g.cyl("Native MCP inlet",(4.84,-.24,.41),.207,.145,g.metal,.025)
g.cyl("Native MCP inlet bore",(4.84,-.24,.489),.11,.04,g.void,.014)
g.line("Direct MCP branches distinctly to gateway",[(2.94,-.879),(4.42,-.879),(4.84,-.49),(4.84,-.28)],g.ink,.025)
g.arrow("Direct MCP arrival",(4.84,-.28),pi/2,g.ink,.17)
g.t("DIRECT MCP",2.82,-.99,.35,f="mono",align="RIGHT")
g.t("Streamable HTTP",4.89,-1.25,.316,g.subtitle,align="RIGHT")
for x in [-2.96,1.02]:
    g.arrow("Request flows forward",(x,upper),0,g.cream,.22,.449)
for x in [-3.18,.82]:
    g.arrow("Result travels back through Site",(x,lower),pi,g.cream,.22,.449)

# Small legends tie the visible sequence to the exact implementation.
g.rule_at(-1.58)
g.t("01 / HOSTED CALL", -5.80,-2.13,.313,g.copper_trace,"mono")
g.t("Owner check", -5.81,-2.83,.685,f="serif")
g.t("ChatGPT calls private Site.", -5.77,-3.40,.439)
g.t("Site checks the owner.", -5.77,-3.91,.439)
g.t("02 / LOCAL CALL",.44,-2.13,.313,g.copper_trace,"mono")
g.t("Scope check", .42,-2.83,.685,f="serif")
g.t("Versioned HTTPS JSON.", .46,-3.40,.439)
g.t("Gateway enforces scopes.", .46,-3.91,.439)
g.rule_at(-4.29)
g.line("Request sample",[(-5.76,-4.91),(-5.17,-4.91)],g.copper_trace,.035)
g.arrow("Request legend direction",(-5.15,-4.91),0,g.copper_trace,.16)
g.t("Call", -4.99,-5.02,.389)
g.line("Result sample",[(-3.58,-4.91),(-2.99,-4.91)],g.teal_trace,.035)
g.arrow("Result legend direction",(-3.59,-4.91),pi,g.teal_trace,.16)
g.t("Result", -2.81,-5.02,.389)
g.t("Lost reply: outcome unknown",5.80,-5.02,.391,g.subtitle,align="RIGHT")
g.render(args[0] if args else "transport.png")
