"""Blender 4.3+ native still production for the SYNAPSE exhibition.
blender -b -t 2 -P records.py -- /path/plate.png field|specimen|dock [resolution percentage]
Geometry, typography and materials are procedural; never reads operational data.
"""
import bpy
from pathlib import Path
from math import radians, sin, cos
from mathutils import Vector
import sys

args = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
out = Path(args[0] if args else 'field-record.png').resolve()
mode = args[1] if len(args) > 1 else 'field'
percent = int(args[2]) if len(args) > 2 else 100
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.samples = 13 if percent < 65 else 26
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = .05
scene.cycles.use_denoising = False
scene.render.resolution_x = 1600
scene.render.resolution_y = 800 if mode in ('field','specimen') else 540
scene.render.resolution_percentage = percent
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.image_settings.compression = 50
scene.view_settings.view_transform = 'AgX'
world = bpy.data.worlds.new('Neutral ambient')
scene.world = world
world.use_nodes=True
world.node_tree.nodes['Background'].inputs[0].default_value = (.34,.38,.42,1)
world.node_tree.nodes['Background'].inputs[1].default_value = .32

def srgb(h):
 def lin(v): return v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4
 return tuple(lin(int(h[k:k+2],16)/255) for k in (0,2,4))+(1.0,)

def mat(name, hex, rough=.45, metallic=0., emission=0, brushed=0):
 m=bpy.data.materials.new(name);m.diffuse_color=srgb(hex);m.use_nodes=True
 b=m.node_tree.nodes.get('Principled BSDF')
 b.inputs['Base Color'].default_value=srgb(hex);b.inputs['Roughness'].default_value=rough;b.inputs['Metallic'].default_value=metallic
 if emission:
  b.inputs['Emission Color'].default_value=srgb(hex);b.inputs['Emission Strength'].default_value=emission
 if brushed:
  n=m.node_tree.nodes;l=m.node_tree.links
  tc=n.new('ShaderNodeTexCoord');mul=n.new('ShaderNodeVectorMath');mul.operation='MULTIPLY';mul.inputs[1].default_value=(8,260,45)
  noise=n.new('ShaderNodeTexNoise');noise.inputs['Scale'].default_value=1.7
  bump=n.new('ShaderNodeBump');bump.inputs['Strength'].default_value=brushed;bump.inputs['Distance'].default_value=.018
  l.new(tc.outputs['Generated'],mul.inputs[0]);l.new(mul.outputs['Vector'],noise.inputs['Vector']);l.new(noise.outputs['Fac'],bump.inputs['Height']);l.new(bump.outputs['Normal'],b.inputs['Normal'])
 return m

dark=mat('Basalt studio board','1b2225', .78, .10)
char=mat('Enamelled shell','19272c',.35,.55,brushed=.16)
copper=mat('Brushed phosphor bronze','bb865c',.31,.73,brushed=.28)
black=mat('Recess','080e12',.51,.2)
paper=mat('Warm rag paper','cebda7',.79)
lead=mat('Carbon black ink','202329',.71)
ivory=mat('Bone infill','ede0cc',.6,emission=.12)
steel=mat('Dark nickel','677477',.34,.79,brushed=.2)
teal=mat('Oxidized cyan enamel','6fabb0',.44,.25,emission=.28)
spectrum=[mat('Slate blue','71849b',.47,emission=.19),mat('Tan','ac9b83',.5,emission=.19),mat('Teal','608f8e',.5,emission=.19),mat('Purple','87769a',.5,emission=.19)]

def box(name, loc, dimensions, material, bevel=.035, angle=0):
 bpy.ops.mesh.primitive_cube_add(size=1,location=loc)
 o=bpy.context.object;o.name=name;o.dimensions=dimensions
 bpy.ops.object.transform_apply(location=False,rotation=False,scale=True)
 o.rotation_euler.z=angle
 if bevel:
  b=o.modifiers.new('Machined rounded edges','BEVEL');b.width=bevel;b.segments=4
  n=o.modifiers.new('Weighted normals','WEIGHTED_NORMAL');n.keep_sharp=True
 o.data.materials.append(material);return o

def cyl(name,loc,radius,depth,material,count=64):
 bpy.ops.mesh.primitive_cylinder_add(vertices=count,radius=radius,depth=depth,location=loc)
 o=bpy.context.object;o.name=name;o.data.materials.append(material)
 b=o.modifiers.new('Relieved edge','BEVEL');b.width=.02;b.segments=3
 o.modifiers.new('Weighted normals','WEIGHTED_NORMAL');return o

def font(weights):
 for f in weights:
  if Path(f).exists(): return bpy.data.fonts.load(f,check_existing=True)
 return bpy.data.fonts.get('Bfont')
serif=font(['/usr/share/fonts/truetype/liberation2/LiberationSerif-Regular.ttf','/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf','C:/Windows/Fonts/times.ttf'])
mono=font(['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf','C:/Windows/Fonts/consola.ttf'])
sans=font(['/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf','/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf','C:/Windows/Fonts/arial.ttf'])
def type(name,body,loc,size,material,face=mono,angle=0):
 c=bpy.data.curves.new(name,'FONT');c.body=body;c.size=size;c.resolution_u=12
 if face is not None:c.font=face
 o=bpy.data.objects.new(name,c);bpy.context.collection.objects.link(o)
 o.location=loc;o.rotation_euler.z=angle;c.materials.append(material)
 return o

def light(name,p,aim,energy,shape,size,size_y=0,color=(1,1,1)):
 l=bpy.data.lights.new(name,'AREA');l.shape=shape;l.size=size;l.energy=energy;l.color=color
 if size_y:l.size_y=size_y
 o=bpy.data.objects.new(name,l);bpy.context.collection.objects.link(o);o.location=p
 o.rotation_euler=(Vector(aim)-o.location).to_track_quat('-Z','Y').to_euler()

def cam(location,aim,scale):
 bpy.ops.object.camera_add(location=location)
 c=bpy.context.object;c.rotation_euler=(Vector(aim)-c.location).to_track_quat('-Z','Y').to_euler()
 c.data.type='ORTHO';c.data.ortho_scale=scale;scene.camera=c

def xy(x,y,cx,cy,a,z):return (cx+x*cos(a)-y*sin(a),cy+x*sin(a)+y*cos(a),z)

box('Seamless floor',(0,0,-.18),(200,200,.25),dark,0)
if mode == 'field':
 cam((.0,-3.0,16),(.0,.0,0),12)
 light('Large warm high key',(-4,-1,8),(0,0,0),1250,'RECTANGLE',7,4,(1,.88,.76))
 light('Cool return strip',(4,4,5),(0,0,0),1050,'RECTANGLE',4,2,(.75,.86,1))
 type('Chassis marking','FIELD RECORD  /  TWO CHECKS',(-5.26,2.20,.0),.28,copper,mono)
 # Tapered punched receipt held by a physical jig.
 cx,cy,a=-2.83,-.35,radians(5)
 box('Receipt deck',xy(0,0,cx,cy,a,.12),(3.75,3.16,.30),black,.075,a)
 box('Printed certificate',xy(0,.04,cx,cy,a,.29),(3.44,2.79,.05),paper,.012,a)
 for x in (-1.37,1.37):
  for y in (-1.24,1.26):
   cyl('Receipt pin',xy(x,y,cx,cy,a,.36),.075,.11,steel)
 type('Record number','01  /  METADATA',xy(-1.34,.86,cx,cy,a,.32),.235,lead,mono,a)
 type('Recorded literal bytes','39 B',xy(-1.34,-.20,cx,cy,a,.32),.85,lead,serif,a)
 box('Receipt engraved line',xy(0,-.50,cx,cy,a,.323),(2.66,.024,.008),lead,.001,a)
 type('No content','FILE SIZE ONLY',xy(-1.34,-.99,cx,cy,a,.32),.234,lead,mono,a)
 # Separate optical image-check aperture. Colors are explanatory, not measured pixels.
 dx,dy,b=2.27,-.08,radians(-7)
 box('Inspection cassette',xy(0,0,dx,dy,b,.22),(4.66,3.46,.49),char,.18,b)
 box('Bronze compression flange',xy(0,.08,dx,dy,b,.48),(3.92,2.66,.16),copper,.092,b)
 box('Recess for optical test',xy(0,.08,dx,dy,b,.58),(3.67,2.42,.13),black,.063,b)
 for i,m in enumerate(spectrum):
  xx=-.861 if i%2==0 else .861
  yy=.604 if i<2 else -.436
  box('Four-color specimen '+str(i+1),xy(xx,yy,dx,dy,b,.66),(1.71,1.025,.08),m,.013,b)
 for x in (-2.11,2.11):
  for y in (-1.49,1.49):
   cyl('Inspection machine fastener',xy(x,y,dx,dy,b,.49),.073,.1,steel)
 type('Specimen label','02  /  IMAGE',xy(-1.88,-1.44,dx,dy,b,.483),.22,ivory,mono,b)
 type('Ledger caption','SEPARATE ACCEPTANCE RECORDS',(-5.25,-2.48,.005),.215,ivory,mono)
elif mode == 'specimen':
 cam((1.1,-7.8,13.5),(0,0,.08),11.7)
 light('Open workshop window',(-5,-1,7),(0,0,0),1450,'RECTANGLE',7,4,(1,.90,.78))
 light('Cyan practical',(4,3,5),(0,0,0),750,'RECTANGLE',6,1.5,(.67,.85,1))
 a=radians(-7)
 def pl(x,y,z):return xy(x,y,0,.04,a,z)
 box('Continuous machined instrument deck',pl(0,0,.11),(9.1,4.25,.43),char,.20,a)
 box('Bronze bed',pl(0,.18,.35),(8.75,3.78,.14),copper,.09,a)
 box('Inset cover',pl(-2.08,.06,.46),(4.23,3.46,.23),black,.07,a)
 box('Specimen proof sheet',pl(1.98,.06,.48),(3.73,3.42,.052),paper,.032,a)
 type('Heading', 'LOCAL CHECKOUT',pl(-3.82,1.04,.583),.36,ivory,sans,a)
 type('File', 'fixture.ts',pl(-3.82,.22,.583),.39,teal,mono,a)
 box('Cover rule',pl(-2.12,-.045,.584),(3.42,.019,.008),steel,.002,a)
 type('Status', 'MODIFIED FILE',pl(-3.82,-.64,.583),.227,ivory,mono,a)
 type('Right heading', 'TEST REPORT',pl(.39,1.05,.510),.33,lead,sans,a)
 type('Result', 'PASSED',pl(.39,.18,.510),.51,lead,serif,a)
 box('Certificate rule',pl(1.95,-.055,.514),(3.14,.017,.008),lead,.001,a)
 type('Evidence label', 'RESULT + ARTIFACT',pl(.39,-.63,.510),.22,lead,mono,a)
 for u in (-4.26,4.26):
  for v in (-1.73,1.87):
   cyl('Deck screw',pl(u,v,.445),.073,.084,steel)
 for i in range(8):
  box('Face vent',pl(-3.70+i*.23,-1.4,.583),(.132,.09,.012),steel,.013,a)
 type('Specimen identification','ILLUSTRATIVE WORKBENCH',(-4.18,-2.63,0),.237,ivory,mono)
else:
 cam((.2,-6.0,11.0),(0,0,.2),12.1)
 light('Warm strip reflections',(-4,-1,5),(0,0,.3),1100,'RECTANGLE',7,1.7,(1,.83,.69))
 light('Rim strip',(3,4,3),(0,0,.28),700,'RECTANGLE',5,1.3,(.63,.85,1))
 a=radians(-12);dx=1.65;dy=.10
 box('Outer cutaway shell',xy(0,0,dx,dy,a,.28),(7.05,2.33,.63),char,.18,a)
 box('Upper face',xy(0,0,dx,dy,a,.626),(6.46,1.86,.105),steel,.11,a)
 box('Return slot trim',xy(.37,0,dx,dy,a,.73),(5.25,.69,.24),copper,.106,a)
 box('Deep slot',xy(.38,0,dx,dy,a,.86),(5.03,.46,.093),black,.074,a)
 box('Returned receipt strip',xy(-.24,-.24,dx,dy,a,.927),(2.88,.80,.070),paper,.016,a)
 for x in (-.90,-.72,-.54):
  box('Receipt rule',xy(x,-.335,dx,dy,a,.973),(.016,.41,.008),lead,.001,a)
 for x in (-3.13,3.13):
  for y in (-.82,.82):
   cyl('Shell fastener',xy(x,y,dx,dy,a,.75),.081,.135,copper)
 for i in range(3):
  cyl('Status lamp',xy(2.62+i*.19,-.64,dx,dy,a,.704),.046,.023,teal if i==0 else black)
 type('Finish mark','RESULT RETURNED',(-5.50,-1.10,0),.32,ivory,sans)
 type('Finish folio','SYNAPSE  /  END PLATE',(-5.49,-1.57,0),.185,copper,mono)

out.parent.mkdir(parents=True,exist_ok=True)
scene.render.filepath=str(out)
bpy.ops.render.render(write_still=True)
