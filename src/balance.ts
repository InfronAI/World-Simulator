import * as T from 'three'

// Colour and confidence refer to original vertex indices. The photo layer
// duplicates the corners, including after a piece has been separated.
export function balanceAttributes(source:T.BufferGeometry, bytes:Uint8Array, photo?:T.BufferGeometry) {
  const ids=source.index
  if (!ids || bytes.length!==source.attributes.position.count*4 ||
      (photo && photo.attributes.position.count!==ids.count)) throw Error('Color data does not match the mesh')
  source.setAttribute('surveyColor',new T.BufferAttribute(bytes,4,true))
  if (photo) {
    const corners=new Uint8Array(ids.count*4)
    for (let i=0;i<ids.count;i++) {
      const j=ids.getX(i)*4
      for(let channel=0;channel<4;channel++) corners[i*4+channel]=bytes[j+channel]
    }
    photo.setAttribute('surveyColor',new T.BufferAttribute(corners,4,true))
  }
}

// Keep the original programme when disabled. Do not change the atlas or
// material of the heat map, room backing, markers or navigation geometry.
export function applyBalance(material:T.MeshBasicMaterial, gain:T.IUniform<number>) {
  const photo=!!material.map
  const compile=material.onBeforeCompile
  const prior=material.customProgramCacheKey()
  material.customProgramCacheKey=()=>prior+'-surveyColor-v1'
  material.onBeforeCompile=function(shader, renderer) {
    compile.call(this,shader,renderer)
    shader.uniforms.surveyGain=gain
    shader.vertexShader='attribute vec4 surveyColor; varying vec4 vSurveyColor;\n'+
      shader.vertexShader.replace('#include <begin_vertex>',`
        #include <begin_vertex>
        vSurveyColor = vec4(surveyColor.rgb * surveyColor.a, surveyColor.a);
      `)
    const detail=photo?`
      // Bounded taps stay inside the five-pixel filtering margin. The
      // high frequencies preserve signs and wood grain without restoring
      // the atlas's large differences in exposure.
      vec2 shift = vec2(1.5 / float(textureSize(map, 0).x));
      vec3 blurred = 0.25 * (
          textureLod(map, vMapUv + shift, 1.0).rgb
        + textureLod(map, vMapUv - shift, 1.0).rgb
        + textureLod(map, vMapUv + vec2(shift.x, -shift.y), 1.0).rgb
        + textureLod(map, vMapUv - vec2(shift.x, -shift.y), 1.0).rgb);
      vec3 low = sRGBTransferOETF(vec4(blurred, 1.0)).rgb;
      vec3 fine = sRGBTransferOETF(vec4(sampleRGB, 1.0)).rgb;
      float coverage = smoothstep(0.0, 0.95, vWeight);
      baseColor += 0.90 * detail * coverage * (fine - mix(low, baseColor, 0.16));
    `:''
    shader.fragmentShader='uniform float surveyGain; varying vec4 vSurveyColor;\n'+
      shader.fragmentShader.replace('#include <alphamap_fragment>',`
        #include <alphamap_fragment>
        if (surveyGain > 0.0 && vSurveyColor.a > 0.0) {
          vec3 baseColor = vSurveyColor.rgb / max(vSurveyColor.a, 0.0001);
          ${detail}
          vec3 x = (clamp(baseColor, 0.0, 1.0)*255.0 + 4.0) / 263.0;
          vec3 result = (263.0*x*surveyGain/(1.0+x*(surveyGain-1.0)) - 4.0) / 255.0;
          vec3 original = sRGBTransferOETF(diffuseColor).rgb;
          vec3 corrected = mix(original, clamp(result, 0.0, 1.0), vSurveyColor.a);
          diffuseColor.rgb = sRGBTransferEOTF(vec4(corrected, 1.0)).rgb;
        }
      `)
  }
}
