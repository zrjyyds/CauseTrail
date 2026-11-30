/** Task-specific accepted syntax, not a general JavaScript sandbox. The sealed
 * compiler enforces this contract before any candidate bytes are evaluated. */
export const TTL_DOCKER_CAPABILITY_REQUIREMENTS = Object.freeze([
  'Docker TTL acceptance supports one unextended export class TTLCache<K,V>, with only private readonly entries = new Map<K,{value:V;expires:number}>() and constructor(private readonly clock:()=>number=Date.now){}.',
  'Methods are set/get/has/delete and optional private live. Bodies support const locals, blocks, if, return, throw new RangeError, fixed Map get/set/has/delete, this clock or declared-method calls, Number.isFinite, literals, {value,expires}, entry.value/entry.expires, arithmetic/comparison/boolean/conditional expressions, optional property access and non-null assertions.',
  'No imports, other top-level code, inheritance, decorators, getters/setters, static members, loops, assignments, callbacks/functions, dynamic properties, prototype/constructor access, process/IO/global access or dynamic code. Out-of-subset equivalent implementations are rejected with TTL_DOCKER_CAPABILITY_SUBSET_REJECTED; this is a capability refusal, not a behavioral failure.',
])

/** Passed only to the fixed sealed compiler, with its own TypeScript parser.
 * This is AST validation, not an interpreter and not a caller-supplied proof. */
export const TTL_DOCKER_CAPABILITY_GUARD = String.raw`
const reject=()=>{throw new Error('TTL_DOCKER_CAPABILITY_SUBSET_REJECTED')}
const tree=ts.createSourceFile('ttl-cache.ts',source,ts.ScriptTarget.ES2022,true,ts.ScriptKind.TS)
if(tree.parseDiagnostics.length||tree.statements.length!==1)reject()
const klass=tree.statements[0]
if(!ts.isClassDeclaration(klass)||klass.name?.text!=='TTLCache'||klass.heritageClauses?.length
 ||klass.modifiers?.length!==1||klass.modifiers[0].kind!==ts.SyntaxKind.ExportKeyword)reject()
const safeName=name=>/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(name)
 &&!['constructor','prototype','__proto__','arguments','eval','exports','module','require','process','global','globalThis','JSON','Object','Array','Function','Map','Number','Date','RangeError','undefined','NaN','Infinity'].includes(name)
const modifierKinds=node=>(node.modifiers??[]).map(item=>item.kind)
const exactly=(values,wanted)=>values.length===wanted.length&&wanted.every(item=>values.includes(item))
const entries=klass.members.filter(ts.isPropertyDeclaration)
const constructors=klass.members.filter(ts.isConstructorDeclaration)
const methods=klass.members.filter(ts.isMethodDeclaration)
if(entries.length!==1||constructors.length!==1||entries.length+constructors.length+methods.length!==klass.members.length)reject()
const entry=entries[0],ctor=constructors[0]
if(!ts.isIdentifier(entry.name)||entry.name.text!=='entries'||entry.questionToken||entry.exclamationToken
 ||!exactly(modifierKinds(entry),[ts.SyntaxKind.PrivateKeyword,ts.SyntaxKind.ReadonlyKeyword])
 ||!entry.initializer||!ts.isNewExpression(entry.initializer)||!ts.isIdentifier(entry.initializer.expression)
 ||entry.initializer.expression.text!=='Map'||(entry.initializer.arguments?.length??0)!==0)reject()
if(ctor.modifiers?.length||ctor.parameters.length!==1||!ctor.body||ctor.body.statements.length)reject()
const clock=ctor.parameters[0]
if(!ts.isIdentifier(clock.name)||clock.name.text!=='clock'||clock.dotDotDotToken||clock.questionToken
 ||!exactly(modifierKinds(clock),[ts.SyntaxKind.PrivateKeyword,ts.SyntaxKind.ReadonlyKeyword])
 ||!clock.initializer||!ts.isPropertyAccessExpression(clock.initializer)
 ||!ts.isIdentifier(clock.initializer.expression)||clock.initializer.expression.text!=='Date'||clock.initializer.name.text!=='now')reject()
const arity=new Map([['set',3],['get',1],['has',1],['delete',1],['live',1]])
const declared=new Set()
for(const method of methods){
 if(!ts.isIdentifier(method.name)||!arity.has(method.name.text)||declared.has(method.name.text)
  ||!method.body||method.asteriskToken||method.questionToken||method.typeParameters?.length
  ||method.parameters.length!==arity.get(method.name.text))reject()
 const mods=modifierKinds(method)
 if(method.name.text==='live'?!exactly(mods,[ts.SyntaxKind.PrivateKeyword]):mods.some(item=>item!==ts.SyntaxKind.PublicKeyword))reject()
 declared.add(method.name.text)
}
if(!['set','get','has','delete'].every(name=>declared.has(name)))reject()
const operators=new Set([ts.SyntaxKind.PlusToken,ts.SyntaxKind.MinusToken,ts.SyntaxKind.AsteriskToken,
 ts.SyntaxKind.SlashToken,ts.SyntaxKind.PercentToken,ts.SyntaxKind.GreaterThanToken,ts.SyntaxKind.GreaterThanEqualsToken,
 ts.SyntaxKind.LessThanToken,ts.SyntaxKind.LessThanEqualsToken,ts.SyntaxKind.EqualsEqualsEqualsToken,
 ts.SyntaxKind.ExclamationEqualsEqualsToken,ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken])
for(const method of methods){
 const locals=new Set(),usedNames=new Set()
 const declare=name=>{if(!safeName(name)||usedNames.has(name))reject();usedNames.add(name);locals.add(name)}
 for(const parameter of method.parameters){
  if(!ts.isIdentifier(parameter.name)||parameter.modifiers?.length||parameter.initializer||parameter.dotDotDotToken||parameter.questionToken)reject()
  declare(parameter.name.text)
 }
 const expression=node=>{
  if(!node)reject()
  if(ts.isIdentifier(node)){if(node.text!=='undefined'&&!locals.has(node.text))reject();return}
  if(ts.isNumericLiteral(node)||ts.isStringLiteral(node)||[ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NullKeyword].includes(node.kind))return
  if(ts.isParenthesizedExpression(node)||ts.isNonNullExpression(node)||ts.isAsExpression(node)||ts.isTypeAssertionExpression(node)){expression(node.expression);return}
  if(ts.isPrefixUnaryExpression(node)){
   if(![ts.SyntaxKind.ExclamationToken,ts.SyntaxKind.PlusToken,ts.SyntaxKind.MinusToken].includes(node.operator))reject()
   expression(node.operand);return
  }
  if(ts.isBinaryExpression(node)){
   if(!operators.has(node.operatorToken.kind))reject();expression(node.left);expression(node.right);return
  }
  if(ts.isConditionalExpression(node)){expression(node.condition);expression(node.whenTrue);expression(node.whenFalse);return}
  if(ts.isObjectLiteralExpression(node)){
   const keys=new Set()
   for(const property of node.properties){
    if(!ts.isIdentifier(property.name)||!['value','expires'].includes(property.name.text)||keys.has(property.name.text))reject()
    keys.add(property.name.text)
    if(ts.isShorthandPropertyAssignment(property)){if(property.objectAssignmentInitializer)reject();expression(property.name)}
    else if(ts.isPropertyAssignment(property))expression(property.initializer)
    else reject()
   }
   if(keys.size!==2)reject();return
  }
  if(ts.isPropertyAccessExpression(node)){
   if(!['value','expires'].includes(node.name.text))reject();expression(node.expression);return
  }
  if(ts.isNewExpression(node)){
   if(!ts.isIdentifier(node.expression)||node.expression.text!=='RangeError'||(node.arguments?.length??0)>1)reject()
   for(const arg of node.arguments??[])if(!ts.isStringLiteral(arg))reject()
   return
  }
  if(ts.isCallExpression(node)){
   const target=node.expression
   if(node.questionDotToken||!ts.isPropertyAccessExpression(target)||target.questionDotToken)reject()
   if(ts.isIdentifier(target.expression)&&target.expression.text==='Number'&&target.name.text==='isFinite'){
    if(node.arguments.length!==1)reject()
   }else if(target.expression.kind===ts.SyntaxKind.ThisKeyword){
    if(target.name.text==='clock'){if(node.arguments.length)reject()}
    else if(!declared.has(target.name.text)||node.arguments.length!==arity.get(target.name.text))reject()
   }else if(ts.isPropertyAccessExpression(target.expression)&&target.expression.expression.kind===ts.SyntaxKind.ThisKeyword
     &&target.expression.name.text==='entries'&&!target.expression.questionDotToken){
    if(!['get','set','has','delete'].includes(target.name.text)||node.arguments.length!==(target.name.text==='set'?2:1))reject()
   }else reject()
   for(const arg of node.arguments)expression(arg)
   return
  }
  reject()
 }
 const statement=node=>{
  if(ts.isBlock(node)){
   const visible=new Set(locals);for(const child of node.statements)statement(child)
   for(const name of locals)if(!visible.has(name))locals.delete(name)
   return
  }
  if(ts.isVariableStatement(node)){
   if(node.modifiers?.length||node.declarationList.flags!==ts.NodeFlags.Const)reject()
   for(const declaration of node.declarationList.declarations){
    if(!ts.isIdentifier(declaration.name)||!declaration.initializer||declaration.exclamationToken)reject()
    expression(declaration.initializer);declare(declaration.name.text)
   }
   return
  }
  if(ts.isIfStatement(node)){expression(node.expression);statement(node.thenStatement);if(node.elseStatement)statement(node.elseStatement);return}
  if(ts.isReturnStatement(node)){if(node.expression)expression(node.expression);return}
  if(ts.isThrowStatement(node)){if(!ts.isNewExpression(node.expression))reject();expression(node.expression);return}
  if(ts.isExpressionStatement(node)){if(!ts.isCallExpression(node.expression))reject();expression(node.expression);return}
  reject()
 }
 statement(method.body)
}
`
