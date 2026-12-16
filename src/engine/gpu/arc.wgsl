// Evaluate an incident ray on the Gaussian's own tangent plane. A numerator and
// denominator varying keep the intersection exact under perspective projection.
struct SurfaceCorner {
    @builtin(position) position:vec4f,
    @location(0) uv:vec2f,
    @location(1) @interpolate(flat) colour:vec4f,
    @location(2) local:vec4f,
    @location(3) @interpolate(flat) site:u32,
    @location(4) @interpolate(flat) filterAxis:vec3f,
    @location(5) offset:vec2f,
    @location(6) @interpolate(flat) record:u32,
}
fn coeff(base:u32)->vec3f{
    return bitcast<vec3f>(vec3u(extension[base],extension[base+1u],extension[base+2u]));
}
fn tint(s:vec4u,eye:vec3f,book:u32)->vec3f{
    let b=book+((s.x>>8u)&255u)*12u;
    let c=book+3072u+((s.x>>16u)&255u)*12u;
    let h=book+6144u+(s.x>>24u)*9u;
    let q=eye-coeff(h);
    let r=dot(q*q,coeff(h+3u))+2.*dot(q.xxy*q.yzz,coeff(h+6u));
    let outlier=max(0.,r-2.82)/3.;
    let damping=.015+.985/(1.+outlier*outlier);
    let sh=coeff(b)+coeff(c)+(coeff(b+3u)+coeff(c+3u))*eye.x+
        (coeff(b+6u)+coeff(c+6u))*eye.y+(coeff(b+9u)+coeff(c+9u))*eye.z;
    let angular=sh*damping;
    let grey=dot(angular,vec3f(.299,.587,.114));
    return unpack4x8snorm(s.w).yzw*(127./300.)+(((angular-grey)*1.10+grey)/.75);
}
fn arcPlane(v:u32,i:u32,deep:bool)->SurfaceCorner{
    let p=projected[sort[sorted.values+i]];
    let major=unpack2x16float(p.axes.x);
    let minor=unpack2x16float(p.axes.y);
    let za=unpack2x16float(p.colour.y);
    let marked=(p.colour.x&0x80000000u)!=0u;
    let r=reach(abs(za.y));
    let uv=(vec2f(f32(v&1u),f32(v>>1u))*2.-1.)*r;
    let shift=major*uv.x+minor*uv.y;
    let px=p.centre+shift;
    var z=0.;
    if(deep){
        let dir=vec3f((p.centre-uniforms.viewport*.5)/uniforms.focal,-1.);
        z=clamp(depth(i)-log(length(dir))/log(uniforms.far/uniforms.near),0.,1.);
    }
    let clip=vec4f(px/uniforms.viewport*2.-1.,z,1.);
    if(!marked){
        return SurfaceCorner(clip,uv,vec4f(unpack2x16float(p.colour.x),za.x,abs(za.y)),vec4f(0.,0.,1.,1.),NONE,vec3f(0.),shift,select(NONE,p.colour.x,za.y<0.));
    }
    let id=p.colour.x&0x7fffffffu;
    let s=vec4u(extension[id],extension[id+1u],extension[id+2u],extension[id+3u]);
    let flag=s.x&255u;
    let gain=1.+f32(flag>>4u)*(2./15.);
    let normal=unpack4x8snorm(s.y).xyz;
    let rot=mat3x3f(uniforms.view[0].xyz,uniforms.view[1].xyz,uniforms.view[2].xyz);
    let centre=vec3f((p.centre-uniforms.viewport*.5)/uniforms.focal,-1.)*rot;
    // Account for the Gaussian's finite support inside the pixel footprint.
    let width2=vec2f(dot(major,major),dot(minor,minor));
    let lens=max(vec2f(.0),1.-uniforms.lowPass/width2);
    let point=major*(uv.x*lens.x)+minor*(uv.y*lens.y);
    let delta=vec3f(point/uniforms.focal,0.)*rot;
    let nz=dot(centre,normal);
    let dz=dot(delta,normal)*sign(nz)/max(.015,abs(nz));
    let disp=(delta-centre*dz)*(40.*za.x);
    let axis=flag&3u;
    let duv=vec2f(disp[(axis+1u)%3u],disp[(axis+2u)%3u]);
    let offset=unpack2x16snorm(s.z)*40.;
    let den=1.+dz;
    let local=vec4f(duv+offset*den,den,gain);
    let mvec=vec3f((minor*inverseSqrt(width2.y))/uniforms.focal,0.)*rot;
    let v3=(mvec-centre*(dot(mvec,normal)*sign(nz)/max(.015,abs(nz))))*(40.*za.x*sqrt(lens.y));
    let dy=vec2f(v3[(axis+1u)%3u],v3[(axis+2u)%3u]);
    let extent=length(dy);
    let extentUV=dy*min(1.12,16./max(extent,.1));
    let colour=tint(s,-normalize(centre),id+extension[id+4u]);
    return SurfaceCorner(clip,uv,vec4f(colour,za.y),local,id,vec3f(extentUV,extent),shift,NONE);
}
@vertex
fn vsSurfaceColour(@builtin(vertex_index) v:u32,@builtin(instance_index) i:u32)->SurfaceCorner{
    return arcPlane(v,i,false);
}
@vertex
fn vsSurfaceDepth(@builtin(vertex_index) v:u32,@builtin(instance_index) i:u32)->SurfaceCorner{
    return arcPlane(v,i,true);
}
fn texel(base:u32, at:u32)->f32{
    return f32(extractBits(extension[base+(at>>2u)],(at&3u)*8u,8u))/255.;
}

fn brightness(id:u32,uv:vec2f)->f32{
    var siteAt=id;
    var offset=uv;
    if((extension[id]&4u)==0u){
        let dir=clamp(vec2i(floor(.5+uv/12.)),vec2i(-1),vec2i(1));
        let k=u32(4+dir.x+3*dir.y);
        if(k!=4u){
            let t=select(k,k-1u,k>4u);
            let d=extractBits(i32(extension[id+6u+(t>>1u)]),(t&1u)*16u,16u);
            if(d!=0){
                siteAt=u32(i32(id)+10*d);
                offset-=vec2f(dir)*12.;
            }
        }
    }
    let code=extension[siteAt+5u];
    let start=siteAt+(code&0x3ffffffu);
    let r=code>>26u;
    let w=2u*r;
    let xy=clamp((offset/6.+1.)*f32(r)-.5,vec2f(0.),vec2f(f32(w-1u)));
    let a=vec2u(xy);
    let b=min(a+1u,vec2u(w-1u));
    let f=fract(xy);
    return mix(mix(texel(start,a.x+a.y*w),texel(start,b.x+a.y*w),f.x),
               mix(texel(start,a.x+b.y*w),texel(start,b.x+b.y*w),f.x),f.y);
}
@fragment
fn fsSurface(c:SurfaceCorner)->@location(0)vec4f{
    let a=c.colour.a*min(1.,exp(-.5*dot(c.uv,c.uv))*c.local.w);
    if(a<1./255.){discard;}
    if(c.record!=NONE){
        var record:array<u32,RECORD_WORDS>;
        let at=uniforms.records+c.record*RECORD_WORDS;
        for(var k=0u;k<RECORD_WORDS;k++){record[k]=extension[at+k];}
        let result=sample_dispatch(record[7]&0xffffu,sample_of(record,c.offset,a));
        if(result.colour.a<1./255.){discard;}
        return result.colour;
    }
    var rgb=c.colour.rgb;
    if(c.site!=NONE){
        let coord=c.local.xy/max(.14,c.local.z);
        let span=c.filterAxis.xy;
        let width=c.filterAxis.z;
        var y=brightness(c.site,coord);
        if(width>1.55){
            let side=brightness(c.site,coord+span*.334)+brightness(c.site,coord-span*.334);
            var mean=(y+side)/3.;
            if(width>6.){
                let a=brightness(c.site,coord+span*.173)+brightness(c.site,coord-span*.173);
                let b=brightness(c.site,coord+span*.484)+brightness(c.site,coord-span*.484);
                mean=(y+a+side*.92+b*.57)/5.98;
            }
            y=mix(y,mean,smoothstep(1.55,2.7,width));
        }
        rgb=clamp(rgb+vec3f(y/.75-.25),vec3f(0.),vec3f(1.));
    }
    return vec4f(rgb*a,a);
}
