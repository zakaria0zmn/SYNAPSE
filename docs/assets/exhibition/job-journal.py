#!/usr/bin/env python3
"""Durable jobs and workflow recovery, cutaway; Blender 4.3+.
blender -b -t 3 --python-exit-code 1 --python job-journal.py -- job-journal.png
An optional second argument selects render percentage.
"""
from math import pi, radians

import bpy
from mathutils import Vector
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
from press import Plate
args=sys.argv[sys.argv.index("--")+1:] if "--" in sys.argv else []
g=Plate(1280,1260,int(args[1]) if len(args)>1 else 100,12.75)
g.t("SYNAPSE   /   RUN RECORD", -5.8,5.70,.34,g.subtitle,"mono",tracking=1.06)
g.t("CUTAWAY  02",5.80,5.70,.34,g.subtitle,"mono",align="RIGHT")
g.rule_at(5.35)
g.t("The receipt outlives the call", -5.83,4.27,1.03,f="serif")
g.t("DURABLE EXECUTION AND WORKFLOW RECOVERY", -5.78,3.68,.312,g.subtitle,"mono",tracking=1.03)

# A sectioned journal, indexed by one observed job rather than by a fake app screen.
sy=1.60; sx=-2.22
existing=set(bpy.context.scene.objects)
g.box("Shallow cast base",(sx,sy,.05),(6.86,2.77,.24),g.black,.14)
g.box("Silver lip",(sx,sy,.20),(6.68,2.59,.13),g.metal,.09)
g.box("Black inlay holding the stack",(sx,sy,.25),(6.38,2.32,.08),g.void,.08)
for k in range(5):
    yy=sy+.77-.28*k
    g.box("Individual indexed leaf",(sx-.13,yy,.35+.095*k),(5.76,1.32,.124),g.metal if k%2==0 else g.black,.075)
    g.box("Exposed index tab",(sx+2.61,yy-.11,.417+.095*k),(.62,.24,.085),g.copper,.041)
    g.cyl("Leaf stamp",(sx+2.65,yy-.11,.472+.095*k),.063,.019,g.void,.009,26)
# One durable receipt can be pulled from the archive without re-running the job.
cy=sy-.58
g.box("Acid-etched bronze job receipt",(sx+.03,cy,.86),(5.44,.83,.18),g.copper,.072)
g.box("Job receipt paper infill",(sx+.03,cy,.962),(5.14,.57,.021),g.cream,.035)
g.t("JOB ID   /   ORIGINAL KEY",sx-2.26,cy-.083,.279,g.ink,"mono",z=.980)
objects=[o for o in bpy.context.scene.objects if o not in existing]
pivot=bpy.data.objects.new("Journal section rig",None); bpy.context.scene.collection.objects.link(pivot)
pivot.location=(sx,sy,0)
bpy.context.view_layer.update()
for o in objects:
    o.parent=pivot
    o.matrix_parent_inverse=pivot.matrix_world.inverted()
pivot.location.z=1.13
pivot.rotation_euler=(radians(19),radians(-12),radians(-6))
# Bound exec evidence couplings.
for x in [-5.14,-4.11,-3.08,-2.05,-1.02]:
    g.cyl("Evidence coupling",(x,.12,.14),.102,.097,g.copper,.014,24)
    g.line("Evidence journaling tap",[(x,.12),(x,.44)],g.copper_trace,.022)
g.t("SQLite",2.21,2.71,.65,g.ink,"serif")
g.t("WORKFLOW EXEC BINDING",2.23,2.22,.264,g.copper_trace,"mono")
g.t("Job, step, attempt,",2.23,1.75,.438,g.ink)
g.t("ref and dispatch",2.23,1.29,.438,g.ink)
g.t("commit before start.",2.23,.82,.438,g.ink)
g.line("Section registration",[(1.42,1.88),(1.81,1.88),(2.06,2.07)],g.rule,.018)
g.rule_at(-.22)
g.t("AFTER A GATEWAY RESTART", -5.78,-.78,.335,g.subtitle,"mono")
g.t("Resume is explicit",5.80,-.78,.35,g.subtitle,align="RIGHT")

# Two logical branches peeled out of the common journal, not an implication of retries
# for every outcome. A broken line deliberately terminates at a physical block.
g.line("Journal index crosses restart seam",[(-4.95,-1.14),(0,-1.14)],g.ink,.018)
g.cyl("Evidence index",(0,-1.14,.1),.094,.08,g.copper,.014,32)
g.line("Completed / adopt",[(0,-1.14),(-.28,-1.45),(-2.73,-1.45),(-2.98,-1.69),(-2.98,-2.15)],g.teal_trace,.033)
g.arrow("Continue to verification",(-2.98,-2.15),-pi/2,g.teal_trace,.23)
g.line("Uncertain / reconcile",[(0,-1.14),(.28,-1.45),(2.73,-1.45),(2.98,-1.69)],g.warn,.033)
g.line("Uncertain / gap",[(2.98,-1.81),(2.98,-1.92)],g.warn,.029)
g.box("Recovery hard stop",(2.98,-2.116,.067),(.65,.19,.13),g.copper,.03)
g.box("Recovery hard stop notch",(2.98,-2.116,.144),(.45,.055,.019),g.void,.01)
g.t("COMPLETED JOB", -5.80,-2.80,.318,g.teal_trace,"mono")
g.t("Adopt, then verify", -5.82,-3.48,.665,f="serif")
g.t("Use the recorded result.", -5.77,-4.09,.457,g.ink)
g.t("Check required evidence.", -5.77,-4.58,.457,g.ink)
g.t("UNCERTAIN WRITE",.38,-2.80,.318,g.warn,"mono")
g.t("Hold and reconcile", .36,-3.48,.665,f="serif")
g.t("Inspect the real effects.", .40,-4.09,.457,g.ink)
g.t("Do not run it again blindly.", .40,-4.58,.457,g.ink)
g.rule_at(-4.94)
g.t("WORKFLOW EXAMPLES", -5.80,-5.52,.304,g.subtitle,"mono")
g.t("Job status is not proof of exit.",5.80,-5.52,.375,g.subtitle,align="RIGHT")
g.render(args[0] if args else "job-journal.png")
